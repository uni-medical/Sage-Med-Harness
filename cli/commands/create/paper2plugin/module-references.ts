// LOCKED: false
import {parse, type CallExpression, type NewExpression, type AnyNode, type Pattern, type MemberExpression, type VariableDeclarator} from 'acorn'
import {ancestor, simple} from 'acorn-walk'
import {analyze} from 'eslint-scope'
import assert from 'node:assert/strict'

// These assertions run in the host after the exported check returns. They
// have no failing source line inside the check. Locate its entry point for
// independent review, never treat the diagnostic as a replacement verdict.
export function hostObservationGap(source:string,stage:string,failure:string) {
  if(stage!=='independent-behavior' && stage!=='independent-integration')return
  const match=/^independent DSH behavior\/integration check failed \(exit 1\): AssertionError \[ERR_ASSERTION\]: (independent runtimeCheck must call real DSH host services, not only mocks|integrationCheck must complete a real Agent task using runTask)\s+at (?:file:\/\/\S{1,2048}\/)?\[eval\d*\]:\d+:\d+(?:\s|$)/.exec(failure)
  if(!match || stage==='independent-behavior' && match[1]!.startsWith('integrationCheck'))return
  const method=stage==='independent-behavior'?'runtimeCheck':'integrationCheck'
  try {
    const {body}=parse(source,{sourceType:'module',ecmaVersion:'latest',locations:true})
    for(const node of body){
      if(node.type!=='ExportNamedDeclaration')continue
      const fn=node.declaration
      const line=fn?.type==='FunctionDeclaration' && fn.id?.name===method ? fn.loc?.start.line :
        fn?.type==='VariableDeclaration' ? fn.declarations.find(d=>d.id.type==='Identifier'&&d.id.name===method&&
          (d.init?.type==='FunctionExpression'||d.init?.type==='ArrowFunctionExpression'))?.loc?.start.line : undefined
      if(line){
        const detail=method==='runtimeCheck'?'宿主没有记录到真实服务调用':'宿主没有记录到 runTask 完成的真实 Agent 任务'
        return {line,method,reason:`第 ${line} 行是 ${method} 入口。${detail}。请独立复核触发分支与实际观测，保留原有断言和对照。`}
      }
    }
  }catch{
    // A malformed module must go through syntax checking first.
    return
  }
}

// Read from the supplied module only. A diagnostic is untrusted text, and
// the line number alone cannot establish that it refers to this revision.
function verifiedFailureLine(lines:readonly string[],failure:string) {
  const matches=new Set<number>()
  for(const m of failure.matchAll(/\bfailing check line ([1-9]\d{0,6}): /g)){
    const line=Number(m[1]), excerpt=lines[line-1]?.trim().slice(0,300)
    const start=m.index!+m[0].length
    if(excerpt && failure.startsWith(excerpt,start) && !/\S/.test(failure[start+excerpt.length]??''))matches.add(line)
  }
  return matches.size===1?[...matches][0]:undefined
}

function assertionBindings(source:string,focus:Set<number>) {
  const bindings:Array<{name:string;declaration:number;line:number;columns:number[]}>=[]
  if(focus.size && source.length<=256*1024){
    try {
      const ast=parse(source,{sourceType:'module',ecmaVersion:'latest',ranges:true,locations:true})
      const manager=analyze(ast as unknown as Parameters<typeof analyze>[0],{
        sourceType:'module',ecmaVersion:2026,ignoreEval:true,
      })
      for(const scope of manager.scopes)for(const variable of scope.variables){
        const declaration=variable.identifiers[0]?.loc?.start.line
        if(!declaration || variable.identifiers.length!==1 || variable.name.length>128)continue
        for(const line of focus){
          if(bindings.length>=24)break
          const columns=variable.references.filter(ref=>ref.isRead() && ref.identifier.loc?.start.line===line)
            .slice(0,12).map(ref=>ref.identifier.loc!.start.column+1)
          if(columns.length)bindings.push({name:variable.name,declaration,line,columns})
        }
      }
    } catch {
      // Runtime diagnostics are still useful when the parser cannot prove a binding.
      bindings.length=0
    }
  }
  return bindings
}

export function independentCheckContext(source:string,failure:string,disputedLine?:number,prior?:{
  stage:string;history:readonly {round:number;stage:string;failure?:string}[]
  installed?:{plugin:string;tests:string}
}) {
  const lines=source.split('\n')
  const failureLine=verifiedFailureLine(lines,failure)
  const sameLineRounds=new Set<number>()
  if(failureLine && prior && (prior.stage==='independent-behavior' || prior.stage==='independent-integration')){
    for(const item of prior.history){
      if(item.stage!==prior.stage || !Number.isSafeInteger(item.round) || item.round<=0 || !item.failure)continue
      if(verifiedFailureLine(lines,item.failure)===failureLine)sameLineRounds.add(item.round)
    }
  }
  const focus=new Set<number>()
  if(failureLine)focus.add(failureLine)
  if(disputedLine && Number.isSafeInteger(disputedLine) && lines[disputedLine-1]?.trim())focus.add(disputedLine)
  const bindings=assertionBindings(source,focus)
  const limit=96000
  const numbered=lines.map((line,i)=>(i+1)+': '+line)
  const full=numbered.join('\n')
  const eventHints=eventPredicateHints(source)
  const methodHints=methodCaseHints(source)
  const fieldHints=fixtureFieldHints(source)
  const bindingHints=resultBindingHints(source)
  const resultFieldHints=failureLine && prior?.installed &&
    (prior.stage==='independent-behavior'||prior.stage==='independent-integration')
    ? nestedFieldHints(source,failureLine,prior.installed) : []
  const locations={failureLine,disputedLine:disputedLine && focus.has(disputedLine)?disputedLine:undefined,
    ...(resultFieldHints.length?{resultFieldHints}:{}),
    ...(bindingHints.length?{bindingHints}:{}),
    ...(eventHints.length?{eventHints}:{}),
    ...(methodHints.length?{methodHints}:{}),
    ...(fieldHints.length?{fieldHints}:{}),
    ...(sameLineRounds.size?{sameLineRounds:[...sameLineRounds].sort((a,b)=>a-b)}:{}),
    bindings,checksTruncated:full.length>limit}
  if(!locations.checksTruncated)return {numbered:full,locations}
  // Preserve original coordinates of omitted lines. Take failure and dispute
  // first, then their immediate context and the module header.
  const keep=new Map<number,string>()
  let left=limit
  const add=(line:number)=>{
    if(keep.has(line))return
    const value=numbered[line-1]
    if(!value)return
    const bounded=value.length<=2000?value:value.slice(0,1999)+'…'
    if(bounded.length+1<=left){left-=bounded.length+1;keep.set(line,bounded)}
  }
  for(const line of focus)add(line)
  for(let i=1;i<=64;i++)for(const line of focus){add(line-i);add(line+i)}
  for(const item of bindings)add(item.declaration)
  for(let i=1;i<=numbered.length && left>=4;i++)add(i)
  return {numbered:[...keep].sort(([a],[b])=>a-b).map(([,s])=>s).join('\n'),locations}
}

export function singleEdit(left:string,right:string) {
  if (left===right || Math.abs(left.length-right.length)>1) return false
  const [a,b]=left.length<=right.length ? [left,right] : [right,left]
  let i=0
  while (i<a.length && a[i]===b[i]) i++
  if (a.length!==b.length) return a.slice(i)===b.slice(i+1)
  return a.slice(i+1)===b.slice(i+1) ||
    a[i]===b[i+1] && b[i]===a[i+1] && a.slice(i+2)===b.slice(i+2)
}

export function similarMethods(host:object,key:string) {
  return Object.getOwnPropertyNames(host).filter(k=>
    singleEdit(k,key) && typeof Object.getOwnPropertyDescriptor(host,k)?.value==='function')
}

// For a zero-argument call interpolated into a string label, check for
// one compatible, similarly named static method. No generated code runs.
// Conditions, expected values and call arguments are out of scope.
function labelMethod(host:object,key:string) {
  if (host!==Math && host!==Date) return
  const tail=/^[a-z][a-zA-Z0-9]{0,31}?([A-Z][a-z0-9]{2,23})$/.exec(key)?.[1]?.toLowerCase()
  const candidates=Object.getOwnPropertyNames(host).filter(k=>{
    const value=Object.getOwnPropertyDescriptor(host,k)?.value
    return typeof value==='function' && value.length===0 && (k===tail || singleEdit(k,key))
  })
  return candidates.length===1 ? candidates[0] : undefined
}

export type InvocationRepair = {
  start:number; end:number; line:number; callLine?:number; assertionLine?:number
  kind:'task-argument'|'dispatch'|'literal-pattern'|'method-type'|'builtin-receiver'|'method-name'|'event-arguments'|'agent-dispose'|'result-field'|'host-member'|'assert-type'|'tool-metadata'
  accepts:(value:string)=>boolean
}

// Read static property names only. A field used by an independent check
// can belong to the host or a fixture, so similarity alone is insufficient.
function propertyUses(code:string) {
  const tree=parse(code,{sourceType:'module',ecmaVersion:'latest',locations:true,ranges:true})
  const seen=new Set<string>(),written=new Set<string>(),reads=new Map<string,MemberExpression[]>()
  ancestor(tree,{
    Literal(node){if(typeof node.value==='string')seen.add(node.value)},
    Property(node,_,chain){
      const key=!node.computed && node.key.type==='Identifier'?node.key.name:
        node.key.type==='Literal' && typeof node.key.value==='string'?node.key.value:undefined
      if(!key)return
      seen.add(key)
      if(chain.at(-2)?.type==='ObjectExpression' && node.kind==='init' && !node.method)written.add(key)
    },
    MemberExpression(node,_,chain){
      if(node.computed || node.property.type!=='Identifier')return
      const key=node.property.name
      seen.add(key)
      const parent=chain.at(-2) as AnyNode|undefined
      if(parent?.type==='AssignmentExpression' && parent.left===node)written.add(key)
      else if(!((parent?.type==='CallExpression'||parent?.type==='NewExpression') && parent.callee===node ||
          parent?.type==='UpdateExpression'||parent?.type==='UnaryExpression' && parent.operator==='delete')){
        const uses=reads.get(key)??[]
        uses.push(node)
        reads.set(key,uses)
      }
    },
  })
  return {seen,written,reads,tree}
}

// The native host annotates the *installed* runtimeCheck assertion. A TAP
// stack, arbitrary path or line number without a matching excerpt cannot
// supply this context. Static matches are hints only, never edit authority.
export function nativeTestFailure(failure:string,tests:string,plugin:string,
  history:readonly {failure?:string;stage?:string}[]) {
  const marker=/\bnative contract \(exit -?\d+\):\s*/
  const detail=marker.exec(failure)
  if(!detail)return
  const source=tests.split('\n')
  const body=failure.slice(detail.index+detail[0].length)
  const line=verifiedFailureLine(source,body)
  if(!line)return
  const assertion=source[line-1]!.trim().slice(0,300)
  const error=body.split(/\bfailing check line /,1)[0]!.replace(/\s+/g,' ').trim().slice(0,180)
  const previousMatches=history.filter(h=>{
    if(!h.failure || h.stage!=='plugin-verification' || !error)return false
    const prefix=marker.exec(h.failure)
    if(!prefix)return false
    const old=h.failure.slice(prefix.index+prefix[0].length)
    // A source edit can move an assertion. Count only the same reported
    // excerpt and error, never infer that its inputs are unchanged.
    const note=/\bfailing check line [1-9]\d{0,6}: /.exec(old)
    if(!note || old.slice(0,note.index).replace(/\s+/g,' ').trim().slice(0,180)!==error)return false
    const at=note.index+note[0].length
    return old.startsWith(assertion,at) && !/\S/.test(old[at+assertion.length]??'')
  }).length
  const bindings=assertionBindings(tests,new Set([line])).slice(0,6)
  const declarations=bindings.map(({name,declaration})=>({name,line:declaration,source:source[declaration-1]!.trim().slice(0,300)}))
  const reasonLines=new Map<number,string>()
  const inputKeys:Array<{sent:string;testLine:number;read:string;pluginLine:number}>=[]
  if(plugin && plugin.length<=256*1024 && tests.length<=256*1024) {
    try {
      const code=plugin.split('\n'),reads=propertyUses(plugin).reads
      simple(parse(plugin,{sourceType:'module',ecmaVersion:'latest',locations:true}),{
        Literal(node) {
          const value=node.value,at=node.loc!.start.line
          if(reasonLines.size<3 && typeof value==='string' && value.trim().length>=6 && error.includes(value))
            reasonLines.set(at,code[at-1]!.trim().slice(0,300))
        },
      })
      const focus=new Set([line,...bindings.map(b=>b.declaration)])
      ancestor(parse(tests,{sourceType:'module',ecmaVersion:'latest',locations:true}),{
        Property(node,_,chain) {
          if(inputKeys.length>=6 || node.computed || node.method || node.kind!=='init' ||
            chain.at(-2)?.type!=='ObjectExpression' || !chain.some(n=>n.type==='CallExpression' && focus.has(n.loc!.start.line)))return
          const sent=node.key.type==='Identifier'?node.key.name:node.key.type==='Literal'?node.key.value:null
          if(typeof sent!=='string' || !/^[A-Za-z_$][\w$]{3,47}$/.test(sent))return
          for(const [read,uses] of reads){
            if(inputKeys.length>=6)break
            if(read.slice(0,2)===sent.slice(0,2) && singleEdit(sent,read))
              inputKeys.push({sent,testLine:node.loc!.start.line,read,pluginLine:uses[0]!.loc!.start.line})
          }
        },
      })
    } catch {reasonLines.clear();inputKeys.length=0}
  }
  return {name:'runtimeCheck',error,previousMatches,installedLine:line,
    beforeAssertion:source.slice(Math.max(0,line-5),line).map(s=>s.slice(0,280)).join('\n'),
    declarations,reasonLines:Object.fromEntries(reasonLines),inputKeys}
}

function referenceBindings(tree:ReturnType<typeof parse>) {
  const manager=analyze(tree as unknown as Parameters<typeof analyze>[0],{
    sourceType:'module',ecmaVersion:2026,ignoreEval:true,
  })
  return new Map(manager.scopes.flatMap(scope=>scope.variables.flatMap(variable=>
    variable.references.map(ref=>[ref.identifier.range![0],variable] as const))))
}

// A self-test can repeat an implementation typo. Show the two spellings
// to the repairer without authorizing a change to either frozen check.
function nestedFieldHints(source:string,line:number,{plugin,tests}:{plugin:string;tests:string}) {
  const hints:Array<{parent:string;read:string;written:string;checkLine:number;testLine:number}>=[]
  if([source,plugin,tests].some(code=>!code||code.length>256*1024))return hints
  try {
    const check=propertyUses(source),index=propertyUses(plugin),suite=propertyUses(tests)
    if(index.written.size>1024||check.reads.size>1024)return hints
    const bindings=referenceBindings(check.tree),inputs=new Set<number>()
    function constant(node:AnyNode) {
      if(node.type!=='Identifier')return
      const binding=bindings.get(node.start),def=binding?.defs[0]
      if(binding?.defs.length!==1||def?.type!=='Variable'||def.parent.kind!=='const'||
         def.node.id.type!=='Identifier'||binding.references.some(ref=>ref.isWrite()&&!ref.init))return
      return (def.node as unknown as VariableDeclarator).init
    }
    simple(check.tree,{Identifier(node) {
      if(node.loc!.start.line!==line)return
      const init=constant(node)
      if(init?.type==='MemberExpression'&&init.end<=node.start)inputs.add(init.start)
    }})
    function member(node:AnyNode|null|undefined):node is MemberExpression & {property:{type:'Identifier'}} {
      return node?.type==='MemberExpression'&&!node.computed&&!node.optional&&node.property.type==='Identifier'
    }
    const name=/^[a-zA-Z_$][\w$]{3,47}$/
    const keys=[...index.written].filter(k=>name.test(k))
    for(const [key,uses] of check.reads){
      if(!name.test(key)||index.seen.has(key)||suite.seen.has(key)||check.written.has(key))continue
      const relevant=uses.filter(use=>inputs.has(use.start)||use.property.loc!.start.line===line)
      if(relevant.length!==1)continue
      const use=relevant[0]!,parent=use.object
      if(!member(use)||!member(parent))continue
      const payload=parent.object.type==='Identifier'?constant(parent.object):parent.object
      if(!member(payload)||payload.property.name!=='value')continue
      const matches=keys.filter(k=>singleEdit(k,key)),written=matches[0]
      if(matches.length!==1||!written||check.seen.has(written)||written.startsWith(key)||
         key.startsWith(written)||written.endsWith(key)||key.endsWith(written))continue
      const field=parent.property.name
      const test=suite.reads.get(written)?.find(n=>member(n)&&member(n.object)&&n.object.property.name===field)
      if(test&&/^[a-zA-Z_$][\w$]{0,47}$/.test(field))hints.push({parent:field,read:key,written,
        checkLine:use.property.loc!.start.line,testLine:test.property.loc!.start.line})
      if(hints.length===4)break
    }
  } catch {
    // The diagnostic is optional. Unparseable artifacts provide no evidence.
    return []
  }
  return hints
}

// Resolve direct calls on a statically registered service. Do not assume
// that a name used by a helper, a dynamic registration or an inherited
// object is the service. Both the implementation and the test are data.
function serviceMethodSites(index:ReturnType<typeof propertyUses>,suite:ReturnType<typeof propertyUses>,
    check:ReturnType<typeof propertyUses>,sites:InvocationRepair[],issues:string[]) {
  const implementation=referenceBindings(index.tree),consumer=referenceBindings(check.tree)
  function hostParameter(node:AnyNode,scope:typeof implementation,names:string[]) {
    if(node.type!=='Identifier')return false
    const binding=scope.get(node.start),defs=binding?.defs
    const def=defs?.[0]
    return defs?.length===1 && def?.type==='Parameter' && def.node.type==='FunctionDeclaration' &&
      def.node.id && names.includes(def.node.id.name) && def.node.params[0]===def.name &&
      !binding?.references.some(ref=>ref.isWrite())
  }
  const services=new Map<string,{keys:Set<string>;methods:Map<string,number>}|undefined>()
  simple(index.tree,{CallExpression(call) {
    const fn=call.callee,name=call.arguments[0]
    if(fn.type!=='MemberExpression'||fn.computed||fn.property.type!=='Identifier'||fn.property.name!=='provide'||
      !hostParameter(fn.object,implementation,['apply'])||name?.type!=='Literal'||typeof name.value!=='string'||
      !/^[a-zA-Z_$][\w$.-]{0,119}$/.test(name.value))return
    if(services.has(name.value)){services.set(name.value,undefined);return}
    services.set(name.value,undefined)
    let value:AnyNode|undefined=call.arguments[1]
    if(value?.type==='Identifier'){
      const binding=implementation.get(value.start),def=binding?.defs[0]
      if(binding?.defs.length!==1||def?.type!=='Variable'||def.node.type!=='VariableDeclarator'||
        def.parent.kind!=='const'||binding.references.some(ref=>ref.isRead() && ref.identifier.range![0]!==value!.start ||
          ref.isWrite() && !ref.init))return
      value=(def.node as unknown as VariableDeclarator).init??undefined
    }
    if(value?.type!=='ObjectExpression')return
    const keys=new Set<string>(),methods=new Map<string,number>()
    for(const property of value.properties){
      if(property.type!=='Property'||property.computed||property.kind!=='init')return
      const key=property.key.type==='Identifier'?property.key.name:
        property.key.type==='Literal' && typeof property.key.value==='string'?property.key.value:undefined
      if(!key||key==='__proto__'||keys.has(key))return
      keys.add(key)
      if(property.value.type==='FunctionExpression'||property.value.type==='ArrowFunctionExpression')
        methods.set(key,property.loc!.start.line)
    }
    services.set(name.value,{keys,methods})
  }})
  const findings=new Map<string,number[]>()
  simple(check.tree,{CallExpression(call) {
    const fn=call.callee
    if(sites.length>=24||call.optional||fn.type!=='MemberExpression'||fn.optional||fn.computed||
      fn.object.type!=='Identifier'||fn.property.type!=='Identifier')return
    const binding=consumer.get(fn.object.start),def=binding?.defs[0]
    if(binding?.defs.length!==1||def?.type!=='Variable'||def.node.type!=='VariableDeclarator'||
      def.parent.kind!=='const'||binding.references.some(ref=>ref.isWrite()&&!ref.init))return
    const value=(def.node as unknown as VariableDeclarator).init
    if(value?.type!=='CallExpression'||value.optional||value.arguments.length!==1)return
    const get=value.callee,name=value.arguments[0]
    if(get.type!=='MemberExpression'||get.optional||get.computed||get.property.type!=='Identifier'||
      get.property.name!=='get'||get.object.type!=='MemberExpression'||get.object.computed||
      get.object.property.type!=='Identifier'||get.object.property.name!=='reflect'||
      !hostParameter(get.object.object,consumer,['runtimeCheck','integrationCheck'])||
      name?.type!=='Literal'||typeof name.value!=='string')return
    const service=services.get(name.value),key=fn.property.name
    if(!service||key.length>64||service.keys.has(key)||suite.seen.has(key))return
    const matches=[...service.methods].filter(([method])=>/^[a-zA-Z_$][\w$]{0,63}$/.test(method)&&singleEdit(method,key))
    const [match]=matches
    if(matches.length!==1||!match||!suite.seen.has(match[0]))return
    const [method,line]=match,property=fn.property,callLine=call.loc!.start.line
    const finding='服务 '+name.value+' 的 '+key+' 未登记，实现第 '+line+' 行及自测使用 '+method+'。'
    const calls=findings.get(finding)??[]
    calls.push(callLine)
    findings.set(finding,calls)
    sites.push({kind:'method-name',line:property.loc!.start.line,callLine,
      start:property.start,end:property.end,accepts:text=>text===method})
  }})
  for(const [finding,lines] of findings)
    issues.push(finding+' 请核对检查第 '+[...new Set(lines)].join('、')+' 行是否为同一调用。')
}

// The implementation and its self-test can identify a public spelling.
// Neither can supply a value or change a predicate in an independent check.
export function resultFieldReview(code:string,plugin:string,tests:string) {
  let index,suite,check
  try {
    index=propertyUses(plugin)
    suite=propertyUses(tests)
    check=propertyUses(code)
  } catch (error) {
    if (error instanceof SyntaxError) return
    throw error
  }
  const keys=[...index.written].filter(k=>/^[a-zA-Z_$][\w$]{3,63}$/.test(k))
  if(keys.length>1024 || check.reads.size>1024)return
  const sites:InvocationRepair[]=[]
  const issues:string[]=[]
  for(const [key,uses] of check.reads){
    if(!/^[a-zA-Z_$][\w$]{3,63}$/.test(key) || index.seen.has(key) || suite.seen.has(key) || check.written.has(key))continue
    // Require a read directly on the successful tool payload. An assertion
    // on a separate host collection or similarly named method is unrelated.
    if(!uses.some(({object})=>object.type==='MemberExpression' && !object.computed &&
      object.property.type==='Identifier' && object.property.name==='value'))continue
    const matches=keys.filter(k=>singleEdit(k,key))
    const [match]=matches
    if(matches.length!==1 || !match || !suite.reads.has(match) || check.seen.has(match) ||
        match.startsWith(key) || key.startsWith(match) || match.endsWith(key) || key.endsWith(match))continue
    if(sites.length+uses.length>24 || uses.some(({property:p})=>code.slice(p.start,p.end)!==key))continue
    issues.push('核对结果字段 '+key+' 与实现写入、自测读取的 '+match+' 是否表示同一字段。')
    for(const {property} of uses)sites.push({kind:'result-field',line:property.loc!.start.line,
      start:property.start,end:property.end,accepts:value=>value===match})
  }
  serviceMethodSites(index,suite,check,sites,issues)
  if(!sites.length)return
  return {diagnostics:{issues,locations:sites.map(({line,kind,start,end})=>({line,kind,token:code.slice(start,end)}))},
    verify:(next:string)=>invocationDelta(code,next,sites)}
}

// Never derive a replacement from text alone. The comparison admits only
// complete tokens at the diagnosed binding and requires byte-identical
// surrounding code. An interrupted or ambiguous edit cannot consume a
// neighboring assertion. No check is executed or rewritten here.
export function invocationDelta(before:string,after:string,updates:readonly InvocationRepair[],line?:number) {
  const tokens=new Map<number,AnyNode>()
  const collect=(node:AnyNode)=>{tokens.set(node.start,node)}
  simple(parse(after,{sourceType:'module',ecmaVersion:'latest'}),{
    ObjectExpression:collect,
    Property(node){if(!node.computed)collect(node.key)},
    MemberExpression(node) {
      if (node.object.type==='MemberExpression') collect(node.object)
      if (!node.computed) collect(node.property)
    },
    Literal:collect,UnaryExpression:collect,
    CallExpression(node) {
      const f=node.callee
      if(f.type==='MemberExpression' && !f.computed && f.property.type==='Identifier' && f.property.name==='dispose' &&
         node.arguments.length===0)collect(node)
      if(f.type==='MemberExpression' && !f.computed && f.object.type==='Identifier' && f.object.name==='JSON' &&
         f.property.type==='Identifier' && f.property.name==='parse')collect(node)
    },
  })
  const changes:{line:number;kind:InvocationRepair['kind']}[]=[]
  let atDispute=false
  let end=0,offset=0
  for(const u of [...updates].sort((a,b)=>a.start-b.start)) {
    if(u.start<end)continue
    const at=u.start+offset, token=tokens.get(at)
    if(!token || !u.accepts(after.slice(at,token.end)))continue
    assert(after.slice(end+offset,at)===before.slice(end,u.start),'changed check outside the named API call')
    // A diagnostic may name the opening call rather than the property.
    // Only the exact property of that parsed call can fulfill it.
    if(line===u.line || line===u.callLine)atDispute=true
    changes.push({line:u.line,kind:u.kind})
    end=u.end
    offset=token.end-end
  }
  assert(changes.length && after.slice(end+offset)===before.slice(end),'unapproved changes to the check')
  if(line!==undefined)assert(atDispute && changes.every(c=>c.kind===changes[0]?.kind),
    'only one verified defect class from the disputed line is allowed')
  return changes
}

function taskArguments(node:CallExpression,helper='runTask') {
  const options=node.arguments[0]
  if(options?.type!=='ObjectExpression' || options.properties.some(p=>p.type!=='Property' || p.computed))return
  const keys=options.properties.map(p=>p.type!=='Property'?'':p.key.type==='Identifier'?p.key.name:
    p.key.type==='Literal'?String(p.key.value):'')
  const missing=['prompt','responses'].filter(k=>!keys.includes(k))
  const extra=helper==='runBaselineTask'?keys.filter(key=>!['prompt','responses'].includes(key)):[]
  if(!missing.length&&!extra.length)return
  const message=extra.length?helper+' accepts only {prompt,responses}. Unknown keys '+JSON.stringify(extra).slice(0,200)+
    '. The disabled Profile has no component-specific callbacks.':helper+' requires {prompt, responses}. Missing '+missing.join(', ')+
    '. Received keys '+JSON.stringify(keys).slice(0,200)+'. Preserve the original task, responses and assertions.'
  return {message,missing,keys,options}
}

function field(node:AnyNode,key:string){
  if(node.type!=='ObjectExpression'||node.properties.some(prop=>prop.type!=='Property'||prop.computed))return
  const matches=node.properties.filter(prop=>prop.type==='Property'&&
    (prop.key.type==='Identifier'?prop.key.name:prop.key.type==='Literal'?prop.key.value:undefined)===key)
  const property=matches[0]
  if(matches.length===1&&property?.type==='Property'&&property.kind==='init')return property.value
}

// Only follow the actual injected context. Fixtures and unrelated methods
// named resume or guard may legitimately use a different calling convention.
function serviceCalls(ast:ReturnType<typeof parse>,manager:ReturnType<typeof analyze>,
    context:(pos:number)=>boolean,report:(node:AnyNode,message:string)=>void) {
  function method(node:AnyNode,service:string,name:string) {
    if(node.type!=='MemberExpression'||node.computed||node.property.type!=='Identifier'||node.property.name!==name)return false
    const owner=node.object
    return owner.type==='MemberExpression'&&!owner.computed&&owner.property.type==='Identifier'&&
      owner.property.name===service&&owner.object.type==='Identifier'&&context(owner.object.start)
  }
  const detached=new Set<number>(),ids=new Map<number,number>()
  for(const scope of manager.scopes)for(const variable of scope.variables) {
    const definition=variable.defs[0]
    if(variable.defs.length===1 && definition?.type==='Variable' && definition.kind==='const' &&
      definition.node.id.type==='Identifier' && !variable.references.some(ref=>ref.isWrite()&&!ref.init))
      for(const ref of variable.references)if(ref.isRead())ids.set(ref.identifier.range![0],definition.name.range![0])
    if(variable.defs.length!==1||definition?.type!=='Variable'||definition.kind!=='const'||
      definition.node.id.type!=='Identifier'||!definition.node.init||
      !method(definition.node.init as AnyNode,'tools','guard')||
      variable.references.some(ref=>ref.isWrite()&&!ref.init))continue
    for(const ref of variable.references)if(ref.isRead())detached.add(ref.identifier.range![0])
  }
  ancestor(ast,{
    // Two successful handle acquisitions in the same linear block cannot
    // both create the same session. A separate scope, catch path, dynamic
    // options or an intervening await needs independent review.
    BlockStatement(block,_state,parents){
      if(parents.some(n=>n.type==='TryStatement'&&'handler' in n&&n.handler))return
      const created=new Map<string|number,number>()
      for(const stmt of block.body){
        const assignment=stmt.type==='VariableDeclaration'&&stmt.kind==='const'&&stmt.declarations.length===1
          ?stmt.declarations[0]?.init:undefined
        const call=assignment?.type==='AwaitExpression'?assignment.argument:undefined
        if(call?.type!=='CallExpression'||call.optional||!method(call.callee,'agents','create')){
          if(!['VariableDeclaration','ExpressionStatement'].includes(stmt.type))created.clear()
          else if(created.size)simple(stmt,{AwaitExpression(){created.clear()}})
          continue
        }
        const value=call.arguments[0]&&field(call.arguments[0],'sessionId')
        const id=value?.type==='Literal'&&typeof value.value==='string'?value.value:
          value?.type==='Identifier'?ids.get(value.start):undefined
        if(!value||id===undefined)continue
        const first=created.get(id)
        if(first!==undefined)report(value,'agents.create reuses the sessionId from line '+first+
          '. Each new Agent needs a unique session. Reuse the live handle for the same Agent and dispose each handle in finally. Keep any shared business identifier separate.')
        else created.set(id,value.loc!.start.line)
      }
    },
    CallExpression(node){
      if(node.callee.type==='Identifier'&&detached.has(node.callee.start))
        report(node,'A detached tools.guard loses the host service receiver. Call ctx.tools.guard(handler) on the injected service or bind the method before use.')
      const options=node.arguments[0]
      if(!options||options.type!=='ObjectExpression')return
      if(method(node.callee,'tools','execute')){
        const agent=field(options,'agent')
        if(agent?.type==='ObjectExpression'&&agent.properties.length===1&&field(agent,'session'))
          report(agent,'tools.execute requires a live Agent for session scope. A literal with only session is not a host Agent. Pass handle.agent from the same host or the actual task Agent. Preserve the scope and assertions.')
        return
      }
      if(method(node.callee,'agents','create')){
        const id=field(options,'sessionId')
        if(id?.type==='Literal'&&id.value==='')report(id,'agents.create requires a non-empty sessionId. Exercise invalid inputs at the public component boundary, keeping real host handles valid.')
        return
      }
      const prompt=method(node.callee,'systemPrompt','section')||method(node.callee,'systemPrompt','context')
      if(!prompt&&!method(node.callee,'agents','resume'))return
      const fields=new Map<string,AnyNode>()
      for(const field of options.properties) {
        if(field.type!=='Property'||field.computed||field.kind!=='init')return
        const key=field.key.type==='Identifier'?field.key.name:field.key.type==='Literal'?field.key.value:undefined
        if(typeof key!=='string'||fields.has(key))return
        fields.set(key,field)
      }
      if(prompt){
        const field=fields.get('text')
        const text=field?.type==='Property'?field.value:undefined
        if(!text || (text.type==='ArrowFunctionExpression'||text.type==='FunctionExpression') && (text.async||text.generator) ||
          text.type==='Literal'&&typeof text.value!=='string')
          report(field??fields.get('content')??node,
            'systemPrompt.section and systemPrompt.context require text as a string or synchronous provider. Return a string for every assembly, using an empty string outside the target session.')
        return
      }
      const creation=fields.get('sessionId')
      if(creation&&!fields.has('resumeSessionId'))report(creation,
        'agents.resume requires resumeSessionId for a persisted session. Preserve the identity and pass it as resumeSessionId. Use sessionId only with agents.create.')
    },
  })
}

// Check the generated ESM without importing it or executing any source. A
// handler's parameters do not introduce bindings for module-level helpers.
// A predicate can be negated by its caller, or deliberately check for an
// absent field. Give the independent reader evidence, never a new verdict.
export function eventPredicateHints(source:string) {
  const hints:string[]=[]
  if(!/turn\/start|user\/message|tool\/(?:call|result)|\b(?:emit|parallel)\b/.test(source))return hints
  try {moduleReferenceIssues(source,'checks',new Map(),[],undefined,undefined,hints)}
  catch {return []} // Syntax and reference diagnostics have their own checks.
  return hints
}

// Only report the nearest enclosing synchronous try with a silent handler.
// A call in a callback, another catch, or a finalizer is outside its guard.
function quietCatchLine(chain:readonly AnyNode[]) {
  for(let i=chain.length-2;i>=0;i--){
    const parent=chain[i]!
    if(parent.type==='FunctionDeclaration'||parent.type==='FunctionExpression'||parent.type==='ArrowFunctionExpression')break
    if(parent.type!=='TryStatement'||parent.block!==chain[i+1]||!parent.handler)continue
    const body=parent.handler.body.body
    if(!body.every(stmt=>stmt.type==='EmptyStatement'||stmt.type==='ReturnStatement'&&
      (!stmt.argument||stmt.argument.type==='Literal'&&(stmt.argument.value===false||stmt.argument.value===null))))return
    return parent.handler.loc?.start.line
  }
}

// Coordinates are diagnostic only. A helper may already yield, a message may
// be built by a factory, or a similarly named object may be user-defined.
export function hostCallSites(source:string){
  type Site={line:number;column:number;api:string;quietCatchLine?:number}
  const publicationSites:Site[]=[],childAgentSites:Site[]=[]
  const observers:Site[]=[],deliveries:Site[]=[]
  if(source.length>256*1024 || !(source.includes('user/message') || source.includes('followup') || source.includes('session/event')))return {}
  let followup=false
  try{
    const tree=parse(source,{sourceType:'module',ecmaVersion:'latest',locations:true})
    ancestor(tree,{
      CallExpression(node,_,chain){
        const callee=node.callee,first=node.arguments[0]
        if(!node.loc || callee.type!=='MemberExpression' || callee.computed || callee.property.type!=='Identifier')return
        const site={line:node.loc.start.line,column:node.loc.start.column+1}
        const receiver=callee.object
        // A helper may deliver to a different agent or run later. Return
        // locations, never a call graph or a verdict inferred from spelling.
        if((callee.property.name==='on' || callee.property.name==='once') && observers.length<4 &&
          first?.type==='Literal' && first.value==='session/event' && node.arguments.length>=2)
          observers.push({...site,api:'session/event'})
        if(deliveries.length<8 && ['followup','steer','send','inject'].includes(callee.property.name) &&
          !(receiver.type==='Identifier' && receiver.name==='ctx')){
          const line=quietCatchLine(chain as AnyNode[])
          deliveries.push({...site,api:callee.property.name,...(line?{quietCatchLine:line}:{})})
        }
        if(callee.property.name==='followup')followup=true
        if(callee.property.name==='create' && childAgentSites.length<8 &&
          receiver.type==='MemberExpression' && !receiver.computed && receiver.property.type==='Identifier' &&
          receiver.property.name==='agents' && receiver.object.type==='Identifier' && receiver.object.name==='ctx' &&
          first?.type==='ObjectExpression' && first.properties.every(p=>p.type==='Property' && !p.computed &&
            p.key.type==='Identifier' && p.key.name!=='agentOptions' && p.key.name!=='setup'))
          childAgentSites.push({...site,api:'ctx.agents.create'})
        if(publicationSites.length>=8 || callee.property.name!=='append' ||
          first?.type!=='Literal' || first.value!=='user/message')return
        const session=receiver.type==='MemberExpression' && !receiver.computed ? receiver.property : receiver
        if(session.type==='Identifier' && session.name==='session')
          publicationSites.push({...site,api:'session.append'})
      }
    })
  }catch{return {}}
  return {...(publicationSites.length?{publicationSites}:{}),...(followup && childAgentSites.length?{childAgentSites}:{}),
    ...(observers.length && deliveries.length ? {sessionDeliverySites:{observers,deliveries}}:{})}
}

// Report only source coordinates. Some object literals belong to internal
// state and never leave the plugin. These sites cannot establish a failure.
export function nonJsonPropertyHints(source:string){
  const sites:{line:number;column:number;kind:string}[]=[]
  if(!source || source.length>256*1024)return sites
  try{
    const tree=parse(source,{sourceType:'module',ecmaVersion:'latest',ranges:true,locations:true})
    const manager=analyze(tree as unknown as Parameters<typeof analyze>[0],{
      sourceType:'module',ecmaVersion:2026,ignoreEval:true,
    })
    const globals=new Set(manager.globalScope?.through.map(ref=>ref.identifier.range![0]))
    ancestor(tree,{
      Property(node,_,chain){
        if(sites.length>=8 || node.kind!=='init' || chain.at(-2)?.type!=='ObjectExpression')return
        const value=node.value
        const kind=value.type==='Identifier' && globals.has(value.start) &&
          ['undefined','Infinity','NaN'].includes(value.name) ? value.name :
          value.type==='UnaryExpression' && value.operator==='void' ? 'undefined' :
          value.type==='Literal' && typeof value.value==='bigint' ? 'BigInt' :
          value.type==='UnaryExpression' && value.operator==='-' &&
            value.argument.type==='Literal' && value.argument.value===0 ? '-0' : undefined
        if(kind)sites.push({line:value.loc!.start.line,column:value.loc!.start.column+1,kind})
      }
    })
  }catch{return []}
  return sites
}

// A value read from a tool result has no statically known prototype.
// Flag case-only discrepancies for the reviewer, never for automatic edits.
const methodsByCase=new Map<string,Set<string>>()
for(const prototype of [Array.prototype,String.prototype,Number.prototype,Map.prototype,Set.prototype]){
  for(const name of Object.getOwnPropertyNames(prototype)){
    if(name==='constructor' || typeof Object.getOwnPropertyDescriptor(prototype,name)?.value!=='function')continue
    const key=name.toLowerCase()
    if(!methodsByCase.has(key))methodsByCase.set(key,new Set())
    methodsByCase.get(key)!.add(name)
  }
}

// A later scripted call may need an ID minted by an earlier one. Never
// replace a literal automatically: it may intentionally test a rejection.
export function resultBindingHints(source:string){
  const hints:string[]=[]
  if(source.length>256*1024)return hints
  function key(p:AnyNode){
    if(p.type!=='Property'||p.computed||p.method||p.kind!=='init')return
    return p.key.type==='Identifier'?p.key.name:p.key.type==='Literal'?p.key.value:undefined
  }
  function read(n:AnyNode,name:string){
    if(n.type!=='ObjectExpression')return
    const entry=n.properties.find(p=>key(p)===name)
    if(entry?.type==='Property')return entry.value
  }
  try{
    simple(parse(source,{sourceType:'module',ecmaVersion:'latest',locations:true}),{
      CallExpression(n){
        if(n.callee.type!=='Identifier'||!['runTask','runBaselineTask'].includes(n.callee.name)||!n.arguments[0])return
        const responses=read(n.arguments[0],'responses')
        if(responses?.type!=='ArrayExpression')return
        let prior=false
        for(const row of responses.elements){
          if(!row||hints.length>=4)break
          const many=read(row,'tools')
          const calls=many?.type==='ArrayExpression'?many.elements:[row]
          let current=false
          for(const call of calls){
            if(!call||!read(call,'tool'))continue
            current=true
            const args=read(call,'arguments')
            if(!prior||args?.type!=='ObjectExpression')continue
            for(const p of args.properties){
              const name=key(p)
              if(hints.length>=4)break
              if(typeof name!=='string'||!/^(?:id|[a-zA-Z][a-zA-Z0-9_]{0,60}(?:Id|ID|_id))$/.test(name)||
                p.type!=='Property'||p.value.type!=='Literal'||typeof p.value.value!=='string'||
                !/^(?:placeholder|[<{][a-z0-9_ -]{1,64}[>}])$/i.test(p.value.value))continue
              hints.push('line '+p.loc!.start.line+': check '+name+
                ' against the earlier tool result. Use explicit resultBindings for generated IDs. Keep deliberate invalid-ID controls literal.')
            }
          }
          prior ||= current
        }
      }
    })
  }catch{return []}
  return hints
}

// A misspelt field in a default fixture may be hidden by the overrides
// in earlier scenarios. Compare only literal records with the same nested
// shape, and disclose source positions and field names, never their values.
export function fixtureFieldHints(source:string){
  if(source.length>256*1024)return []
  const shapes=new Map<string,Map<string,number[]>>(),hints:string[]=[]
  const siblings=new Map<string,Set<string>>()
  function oneEdit(a:string,b:string){
    if(a[0]!==b[0] || a.at(-1)!==b.at(-1) || Math.abs(a.length-b.length)>1)return false
    if(a.length>b.length)[a,b]=[b,a]
    let i=0
    while(i<a.length&&a[i]===b[i])i++
    if(i===a.length)return false
    if(a.length!==b.length)return a.slice(i)===b.slice(i+1)
    return a.slice(i+1)===b.slice(i+1) ||
      a[i+1]===b[i]&&a[i]===b[i+1]&&a.slice(i+2)===b.slice(i+2)
  }
  function key(n:AnyNode){
    if(n.type!=='Property'||n.computed||n.method||n.kind!=='init')return
    const value=n.key.type==='Identifier'?n.key.name:n.key.type==='Literal'?n.key.value:undefined
    if(typeof value==='string'&&/^[a-zA-Z_]\w{0,63}$/.test(value))return value
  }
  try{
    simple(parse(source,{sourceType:'module',ecmaVersion:'latest',locations:true}),{
      ObjectExpression(n){
        if(n.properties.length>64)return
        const names=n.properties.map(key).filter((k):k is string=>!!k&&k.length>=7)
        for(const name of names){
          const others=siblings.get(name)??new Set<string>()
          for(const other of names)others.add(other)
          siblings.set(name,others)
        }
      },
      Property(n){
        const name=key(n)
        if(!name||name.length<7||n.value.type!=='ObjectExpression')return
        const fields=n.value.properties
        if(fields.length<2||fields.length>16)return
        const names=fields.map(key)
        if(names.includes(undefined)||new Set(names).size!==names.length)return
        const shape=names.sort().join(',')
        const uses=shapes.get(shape)??new Map<string,number[]>()
        const sites=uses.get(name)??[]
        sites.push(n.key.loc!.start.line)
        uses.set(name,sites)
        shapes.set(shape,uses)
      }
    })
  }catch{return []}
  for(const uses of shapes.values()){
    if(uses.size<2||uses.size>32)continue
    for(const [name,lines]of uses){
      if(lines.length!==1)continue
      const similar=[...uses].filter(([other,sites])=>sites.length>=2 && !sites.includes(lines[0]!) &&
        !siblings.get(name)?.has(other) && oneEdit(name,other))
      if(similar.length!==1)continue
      const [peer,sites]=similar[0]!
      hints.push('line '+lines[0]+': '+name+' and '+peer+' (lines '+sites.slice(0,3).join(', ')+
        ') have the same nested keys. Check fixture defaults, overrides and the field read at the assertion.')
      if(hints.length===4)return hints
    }
  }
  return hints
}

export function methodCaseHints(source:string){
  if(source.length>256*1024)return []
  const hints=new Map<string,string>(),custom=new Set<string>()
  function declare(key:AnyNode){
    if(key.type==='Identifier')custom.add(key.name)
    if(key.type==='Literal'&&typeof key.value==='string')custom.add(key.value)
  }
  try{
    const tree=parse(source,{sourceType:'module',ecmaVersion:'latest',locations:true})
    simple(tree,{
      Property(node){declare(node.key)},
      PropertyDefinition(node){declare(node.key)},
      MethodDefinition(node){declare(node.key)},
      AssignmentExpression(node){if(node.left.type==='MemberExpression')declare(node.left.property)},
      CallExpression(node){
        const callee=node.callee
        if(node.optional || callee.type!=='MemberExpression' || callee.optional || callee.computed ||
          callee.property.type!=='Identifier' || callee.object.type==='ArrayExpression')return
        const name=callee.property.name
        const matches=methodsByCase.get(name.toLowerCase())
        if(matches?.size!==1 || matches.has(name) || hints.has(name))return
        hints.set(name,'line '+callee.property.loc!.start.line+': '+name+'() differs in case from '+[...matches][0]+
          '(). Check the receiver type and whether the method is custom. Keep arguments and assertions unchanged.')
      }
    })
  }catch{return []}
  return [...hints].filter(([key])=>!custom.has(key)).slice(0,8).map(([,text])=>text)
}

export function moduleReferenceIssues(code:string,mode:'module'|'native'|'checks'='module',
    counts?:Map<string,number>,expectedRoles:readonly string[]=[],repairs?:InvocationRepair[],referenceLines?:Set<number>,
    eventHints?:string[]) {
  const nativeOnly=mode==='native'
  const ast=parse(code,{sourceType:'module',ecmaVersion:'latest',ranges:true,locations:true})
  const manager=analyze(ast as unknown as Parameters<typeof analyze>[0],{
    sourceType:'module',ecmaVersion:2026,ignoreEval:true,
  })
  const optional=new Set<string>(), calls=new Map<number,CallExpression>(), tools=new Set<number>()
  const constructors=new Set<number>(),testImports=new Map<number,number>()
  const arrayMembers:{receiver:AnyNode;property:AnyNode;key:string}[]=[]
  const arrayCalls=new Set<number>()
  // Check direct calls on standard namespaces only. If the global is
  // passed around, extended or probed, its members may be supplied by code
  // outside this module. Never evaluate generated member expressions.
  const namespaces=new Map<string,object>([['Math',Math],['JSON',JSON],['Date',Date],['Reflect',Reflect],['Intl',Intl],['crypto',globalThis.crypto]])
  const mathCalls=new Set<number>()
  const interpolated=new Map<number,AnyNode>()
  const properties=new Map<number,string>(),direct=new Map<number,{key:string;line:number;receiver:AnyNode}>()
  const writes=new Set<number>()
  // Independent handlers may run in either order. Global state cannot
  // carry their injected arguments. Limit this check to direct writes,
  // leaving reads, property names in strings and shadowed locals alone.
  function recordWrite(target:AnyNode) {
    if (mode!=='checks') return
    const value=target.type==='ChainExpression' ? target.expression : target
    const owner=value.type==='MemberExpression' ? value.object : value
    if (owner.type==='Identifier' && (owner.name==='globalThis' || owner.name==='global')) writes.add(owner.start)
  }
  function memberCall(node:CallExpression|NewExpression) {
    const ref=node.callee
    if (ref.type==='MemberExpression' && !(node.type==='CallExpression' && node.optional) && !ref.optional && !ref.computed &&
        ref.object.type==='Identifier' && ref.property.type==='Identifier') {
      direct.set(ref.object.start,{key:ref.property.name,line:ref.property.loc!.start.line,receiver:ref.object})
    }
  }
  simple(ast,{
    ImportDeclaration(node) {
      if(node.source.value!=='node:test')return
      for(const spec of node.specifiers){
        if(spec.type!=='ImportSpecifier' ||
          ['test','it','describe','suite'].includes(String(spec.imported.type==='Identifier'?spec.imported.name:spec.imported.value)))
          testImports.set(spec.local.start,spec.loc!.start.line)
      }
    },
    VariableDeclaration(node) {
      if(mode!=='checks'||node.kind!=='const')return
      for(const {id,init} of node.declarations) {
        if(id.type!=='Identifier'||init?.type!=='TemplateLiteral'||!init.quasis.some(q=>q.value.raw.length))continue
        for(const e of init.expressions) {
          if(e.type!=='CallExpression'||e.optional||e.arguments.length)continue
          const ref=e.callee
          if(ref.type==='MemberExpression'&&!ref.optional&&!ref.computed&&
              ref.object.type==='Identifier'&&ref.property.type==='Identifier')
            interpolated.set(ref.object.start,ref.property)
        }
      }
    },
    AssignmentExpression(node) {recordWrite(node.left)},
    UpdateExpression(node) {recordWrite(node.argument)},
    UnaryExpression(node) {
      if (node.operator==='delete') recordWrite(node.argument)
      if (node.operator==='typeof' && node.argument.type==='Identifier') optional.add(node.argument.name)
    },
    MemberExpression(node) {
      if(node.computed || node.property.type!=='Identifier')return
      const receiver=node.object
      if(receiver.type==='ArrayExpression' || ((receiver.type==='CallExpression' || receiver.type==='NewExpression') &&
          receiver.callee.type==='Identifier' && receiver.callee.name==='Array'))
        arrayMembers.push({receiver,property:node.property,key:node.property.name})
      if(node.object.type!=='Identifier')return
      properties.set(node.object.start,node.property.name)
      if (node.object.name==='globalThis') optional.add(node.property.name)
      if (node.property.name==='tools' && !node.optional) tools.add(node.object.start)
    },
    CallExpression(node) {
      if (node.callee.type==='Identifier') calls.set(node.callee.start,node)
      memberCall(node)
      const callee=node.callee
      if(callee.type==='MemberExpression' && !node.optional && !callee.optional && !callee.computed &&
          callee.property.type==='Identifier')arrayCalls.add(callee.property.start)
    },
    NewExpression(node) {
      if(node.callee.type==='Identifier')constructors.add(node.callee.start)
      memberCall(node)
    },
  })
  const issues=new Map<string,string>()
  const locations=new Map<string,{identity:string;lines:Set<number>}>()
  // Limit the text sent to DSH, independently of the complete comparison
  // between scratch drafts. A sixth pre-existing error can become visible
  // after the first one is fixed. Repeated uses of one name matter too.
  function describe(key:string,line:number,identity=key) {
    if (counts) counts.set(identity,(counts.get(identity) ?? 0)+1)
    referenceLines?.add(line)
    const first=locations.get(key)
    if (first?.identity===identity) {
      if (first.lines.size<17) first.lines.add(line)
    } else if (!issues.has(key) && issues.size<5) {
      locations.set(key,{identity,lines:new Set([line])})
    }
    return issues.size<5 && !issues.has(key)
  }
  function finish() {
    for (const [key,message] of issues) {
      const lines=[...(locations.get(key)?.lines ?? [])].sort((a,b)=>a-b)
      if (lines.length<2) continue
      issues.set(key,message+' Confirmed locations: '+lines.slice(0,16).map(line=>'line '+line).join(', ')+
        (lines.length>16?', and more.':'.'))
    }
    return issues
  }
  const globals=manager.globalScope!.through
  const offer=(node:AnyNode,kind:InvocationRepair['kind'],accepts:InvocationRepair['accepts'],callLine?:number,assertionLine?:number)=>{
    if(node.loc!.start.line===node.loc!.end.line)
      repairs?.push({start:node.start,end:node.end,line:node.loc!.start.line,kind,accepts,
        ...(callLine && callLine!==node.loc!.start.line?{callLine}:{}),...(assertionLine?{assertionLine}:{})})
  }
  for (const {identifier} of globals) {
    if (!writes.has(identifier.range![0])) continue
    if (!describe('global-write',identifier.loc!.start.line)) continue
    issues.set('global-write','line '+identifier.loc!.start.line+': independent checks cannot write to '+identifier.name+
      '. Pass ctx, assert or runTask explicitly to each helper and update every call. Preserve the assertions.')
    if (!counts) break
  }
  // A test-registration import and an assertion library have distinct
  // APIs. The actual binding is known even when the import is aliased.
  // Keep registration calls, shadowed locals, and feature probes intact.
  for(const scope of manager.scopes)for(const binding of scope.variables){
    const line=testImports.get(binding.identifiers[0]?.range?.[0] ?? -1)
    if(line===undefined || binding.identifiers.length!==1 || binding.references.some(ref=>ref.isWrite()))continue
    const refs=binding.references.map(ref=>ref.identifier.range![0])
    if(refs.some(pos=>!calls.has(pos) && !direct.has(pos) && !properties.has(pos)))continue
    const probed=new Set(refs.filter(pos=>!direct.has(pos)).map(pos=>properties.get(pos)))
    for(const pos of refs){
      const member=direct.get(pos)
      if(!member || probed.has(member.key) || typeof Object.getOwnPropertyDescriptor(assert,member.key)?.value!=='function')continue
      const key='node:test assertions ('+binding.name+')'
      if(!describe(key,member.line,'node-test-assert:'+binding.name))continue
      issues.set(key,'line '+member.line+': '+binding.name+' is the node:test registration binding (import line '+line+
        '). '+binding.name+'.'+member.key+' is an assertion call. Import node:assert/strict once and change the receiver of every listed assertion call, preserving all arguments and test registrations.')
    }
  }
  // Only immediate array values have a known receiver type here. An
  // aliased/modified constructor or an explicitly probed prototype makes
  // inference unsafe. A spelling hint never changes the module.
  const arrays=globals.filter(ref=>ref.identifier.name==='Array')
  const arrayRefs=new Set(arrays.map(ref=>ref.identifier.range![0]))
  if(!arrays.some(ref=>{
    const pos=ref.identifier.range![0]
    return ref.isWrite() || properties.get(pos)==='prototype' ||
      (!calls.has(pos) && !constructors.has(pos) && !properties.has(pos))
  })){
    const members=arrayMembers.filter(({receiver})=>receiver.type==='ArrayExpression' ||
      (receiver.type==='CallExpression' || receiver.type==='NewExpression') && arrayRefs.has(receiver.callee.start))
    const probed=new Set(members.filter(({property})=>!arrayCalls.has(property.start)).map(({key})=>key))
    for(const {property,key} of members){
      if(probed.has(key) || key in Array.prototype)continue
      const similar=similarMethods(Array.prototype,key)
      if(similar.length!==1)continue
      const name='Array.prototype.'+key,line=property.loc!.start.line
      if(describe(name,line))issues.set(name,'line '+line+': '+name+' is unavailable on this immediate array value. Check Array.prototype.'+
        similar[0]+'. Preserve the receiver and arguments.')
      offer(property,'method-name',next=>next===similar[0])
    }
  }
  function helperLocations(name:string) {
    // Report each affected declaration once. Resolve references from the
    // declaration's own binding so a shadowed helper never supplies a line.
    const locations=new Map<number,string>()
    for (const ref of globals) {
      if (ref.identifier.name!==name) continue
      const scope=ref.from.variableScope, def=scope.block
      if (def.type!=='FunctionDeclaration' || !def.id || !def.loc || locations.has(def.loc.start.line)) continue
      const binding=scope.upper?.set.get(def.id.name)
      if (binding?.defs.length!==1 || binding.defs[0]!.node!==def) continue
      const lines=binding.references.flatMap(r=>{
        const call=calls.get(r.identifier.range![0])
        return call ? [call.loc!.start.line] : []
      })
      const where=lines.length ? ', calls '+lines.slice(0,16).join(',')+(lines.length>16?', …':'') : ''
      locations.set(def.loc.start.line,def.id.name.slice(0,60)+' (line '+def.loc.start.line+where+')')
      if (locations.size===4) break
    }
    return locations.size?' Check '+[...locations.values()].join(' and ')+'.':''
  }
  const probed=new Set<string>()
  for (const {identifier:{name,range}} of globals) {
    if (!namespaces.has(name) || direct.has(range![0])) continue
    const key=properties.get(range![0])
    if (key) probed.add(name+'.'+key)
    else namespaces.delete(name)
  }
  for (const {identifier,from} of globals) {
    const {name,loc,range}=identifier
    if(nativeOnly && name==='runTask') {
      const call=calls.get(range![0]), invalid=call && taskArguments(call)
      if(invalid && describe(name,loc!.start.line))issues.set(name,invalid.message)
    }
    const member=direct.get(range![0]), host=namespaces.get(name)
    if (member && host) {
      const key=name+'.'+member.key
      const property=Object.getOwnPropertyDescriptor(host,member.key)
      if(mode==='checks' && name==='Math' && typeof property?.value==='function' && !probed.has(key))mathCalls.add(range![0])
      if (probed.has(key) || (property ? !('value' in property) || typeof property.value==='function' : member.key in host)) continue
      const other=[...namespaces].filter(([k,value])=>k!==name && value &&
        [value,Object.getPrototypeOf(value)].some(obj=>obj && obj!==Object.prototype && obj!==Function.prototype &&
          typeof Object.getOwnPropertyDescriptor(obj,member.key)?.value==='function'))
      const receiver=other.length===1 && !manager.scopes.some(s=>s.set.has('globalThis')) ?
        'globalThis.'+other[0]![0] : undefined
      if(receiver && mode==='checks')offer(member.receiver,'builtin-receiver',s=>s===receiver)
      const site=interpolated.get(range![0])
      const method=site && !other.length && !property ? labelMethod(host,member.key) : undefined
      if(site && method)offer(site,'method-name',s=>s===method)
      if (!describe(key,member.line)) continue
      const similar=similarMethods(host,member.key)
      const hint=receiver ? ' Check whether '+receiver+'.'+member.key+' is the intended built-in.'
        : method ? ' Check whether '+name+'.'+method+'() was intended in this string. Preserve the rest of the label.'
        : similar.length===1 ? ' Check whether '+name+'.'+similar[0]+' has the intended behavior.'
        : member.key in globalThis ? ' Check whether globalThis.'+member.key.slice(0,80)+' was intended.'
        : name==='Math' ? ' For a unique callId use globalThis.crypto.randomUUID().' : ''
      issues.set(key,'line '+member.line+': '+key.slice(0,90)+
        ' is not a built-in method in this Node runtime. Check the API or define a local helper.'+hint)
      if (!counts && issues.size===5) break
      continue
    }
    if (nativeOnly || name in globalThis || optional.has(name) || !describe(name,loc!.start.line)) continue
    // A close spelling in the same lexical chain is a hint for DSH, never
    // an automatic substitution or evidence that two values are equivalent.
    const nearby=new Set<string>()
    if (name.length>=4 && name.length<=80) {
      for (let scope:typeof from|null=from;scope && nearby.size<2;scope=scope.upper) {
        for (const local of scope.set.keys()) {
          if (/^[a-zA-Z_$][\w$]{2,79}$/.test(local) && singleEdit(name,local)) nearby.add(local)
          if (nearby.size>1) break
        }
      }
    }
    const hint=name==='assert' || name==='ctx'
      ? 'Pass the handler parameter into the helper and update its callers.'+helperLocations(name)
      : nearby.size===1 ? 'Check the similarly spelled local declaration '+[...nearby][0]+'.'
      : 'Check the declaration, spelling and lexical scope.'
    issues.set(name,'line '+loc!.start.line+': '+name.slice(0,80)+' is not defined. '+hint)
    if (!counts && issues.size===5) break
  }
  if (nativeOnly) return finish()
  function handlerBindings() {
    // Match the actual handler parameters, including renamed destructuring.
    // A local helper with the same name has no host contract.
    const injected=new Map<number,string>()
    for(const stmt of ast.body) {
      if(stmt.type!=='ExportNamedDeclaration' || stmt.declaration?.type!=='FunctionDeclaration')continue
      const fn=stmt.declaration
      if(!['runtimeCheck','integrationCheck'].includes(fn.id?.name??''))continue
      const scope=manager.scopes.find(s=>s.type==='function' && s.block.range?.[0]===fn.start)
      const bind=(name:string,source:string)=>{
        const variable=scope?.set.get(name)
        if(variable?.defs.length!==1 || variable.references.some(ref=>ref.isWrite()))return
        for(const ref of variable.references)injected.set(ref.identifier.range![0],source)
      }
      const [context,assertion,meta]=fn.params
      if(context?.type==='Identifier')bind(context.name,'context')
      if(assertion?.type==='Identifier')bind(assertion.name,'assert')
      if(meta?.type==='ObjectPattern')for(const prop of meta.properties) {
        if(prop.type!=='Property' || prop.computed || prop.key.type!=='Identifier' || prop.value.type!=='Identifier')continue
        if(['role','runTask','runBaselineTask'].includes(prop.key.name))bind(prop.value.name,prop.key.name)
      }
    }
    const report=(node:AnyNode,message:string)=>{
      const key='checks:'+node.start
      if(describe(key,node.loc!.start.line))issues.set(key,'line '+node.loc!.start.line+': '+message)
    }
    serviceCalls(ast,manager,pos=>injected.get(pos)==='context',report)
    // A const binding can still refer to an object that was changed or
    // aliased. Only infer host ownership and event types for stable reads.
    const unsafe=new Set<number>()
    let changesDecoder=false
    function unsafeRoot(expr:AnyNode):void {
      let root=expr
      while(root.type==='MemberExpression' || root.type==='ChainExpression')
        root=root.type==='ChainExpression'?root.expression:root.object
      if(root.type==='Identifier') {
        unsafe.add(root.start)
        if(['JSON','globalThis','global'].includes(root.name))changesDecoder=true
      }
    }
    simple(ast,{
      AssignmentExpression(node) {unsafeRoot(node.left);unsafeRoot(node.right)},
      UpdateExpression(node) {unsafeRoot(node.argument)},
      UnaryExpression(node) {if(node.operator==='delete')unsafeRoot(node.argument)},
      VariableDeclarator(node) {if(node.init)unsafeRoot(node.init)},
      CallExpression(node) {
        const callee=node.callee
        if(callee.type==='MemberExpression' && callee.property.type==='Identifier' &&
          ['assign','defineProperty','defineProperties','setPrototypeOf','set','deleteProperty'].includes(callee.property.name) &&
          node.arguments[0])unsafeRoot(node.arguments[0])
      },
    })
    const member=(node:AnyNode,key:string)=>node.type==='MemberExpression' && !node.computed &&
      !node.optional && node.property.type==='Identifier' && node.property.name===key ? node.object : undefined
    // The registry returns a handle. Only the owner can dispose of this
    // particular agent. Follow a single creation, including the common
    // let h = null / try / finally shape. Never guess from a variable name.
    const hosts=new Map<number,number>()
    for(const scope of manager.scopes) for(const variable of scope.variables){
      const refs=variable.references
      if(!refs.length || refs.some(r=>injected.get(r.identifier.range![0])!=='context' ||
          unsafe.has(r.identifier.range![0])))continue
      for(const ref of refs)hosts.set(ref.identifier.range![0],refs[0]!.identifier.range![0])
    }
    const handles=new Map<number,number>(),access=new Set<number>()
    const awaited=new Map<number,CallExpression>()
    simple(ast,{
      AwaitExpression({argument}){
        if(argument.type==='CallExpression' && !argument.optional)awaited.set(argument.start,argument)
      },
      MemberExpression(node){
        const id=member(node,'agent')
        if(id?.type==='Identifier')access.add(id.start)
        if(node.optional && !node.computed && node.property.type==='Identifier' &&
           node.property.name==='agent' && node.object.type==='Identifier')access.add(node.object.start)
      },
    })
    const registry=(call:CallExpression,key:string)=>{
      const service=member(call.callee,key)
      const context=service && member(service,'agents')
      return context?.type==='Identifier'?hosts.get(context.start):undefined
    }
    for(const scope of manager.scopes)for(const variable of scope.variables){
      const def=variable.defs[0]
      if(variable.defs.length!==1 || def?.type!=='Variable' || (def.kind!=='const' && def.kind!=='let') ||
         def.node.id.type!=='Identifier')continue
      const writes=variable.references.filter(r=>r.isWrite() && !(r.init && r.writeExpr?.type==='Literal' && r.writeExpr.value===null))
      const init=writes[0]?.writeExpr
      if(writes.length!==1 || init?.type!=='AwaitExpression' || init.argument.type!=='CallExpression')continue
      const create=awaited.get(init.argument.range![0])
      const owner=create && (registry(create,'create') ?? registry(create,'resume'))
      if(owner===undefined)continue
      const reads=variable.references.filter(r=>r.isRead())
      if(reads.some(r=>!access.has(r.identifier.range![0]) || unsafe.has(r.identifier.range![0]) ||
           r.identifier.range![0]<init.range![1]))continue
      for(const ref of reads)handles.set(ref.identifier.range![0],owner)
    }
    for(const call of awaited.values()){
      const object=member(call.callee,'close') ?? member(call.callee,'dispose') ?? member(call.callee,'release')
      const owner=object && member(object,'agent')
      // An Agent is borrowed from its creating handle. Treat this as a
      // diagnostic only. Never rewrite an independent check on its behalf.
      if(owner?.type==='Identifier' && handles.has(owner.start))
        report(call,'A DSH Agent has no close, dispose or release method. Keep the handle returned by create or resume. Await '+owner.name.slice(0,80)+'.dispose() in finally and pass handle.agent to tools.')
      const ctx=registry(call,'release')
      if(ctx===undefined)continue
      report(call,'AgentRegistry has no release method. Keep the handle returned by await ctx.agents.create or resume. Await handle.dispose() in finally and pass handle.agent to tools.')
      const arg=call.arguments[0]
      const handle=arg && member(arg,'agent')
      if(mode==='checks' && call.arguments.length===1 && handle?.type==='Identifier' && handles.get(handle.start)===ctx &&
         /^[a-zA-Z_$][\w$]*$/.test(handle.name))
        offer(call,'agent-dispose',value=>value===handle.name+'.dispose()')
    }
    return {injected,report,unsafe,changesDecoder,member,handles}
  }
  // Generated self-tests and independent checks receive the same host.
  // Self-tests have their own fixtures and no independent assertion policy.
  if(mode==='module' && /\b(?:runtimeCheck|integrationCheck)\b/.test(code) && /\b(?:agents|tools|systemPrompt)\b/.test(code))handlerBindings()
  if(mode==='checks'){
    const {injected,report,unsafe,changesDecoder,member,handles}=handlerBindings()
    const variables=new Map<number,Set<number>>()
    for(const scope of manager.scopes)for(const variable of scope.variables) {
      const def=variable.defs[0]
      if(variable.defs.length!==1 || def?.type!=='Variable' || def.kind!=='const' ||
        variable.references.some(r=>r.isWrite() && !r.init || unsafe.has(r.identifier.range![0])))continue
      variables.set(def.name.range![0],new Set(variable.references.filter(r=>r.isRead()).map(r=>r.identifier.range![0])))
    }
    const results=new Set<number>(),events=new Set<number>()
    const stablePredicates=new Set<number>()
    for(const scope of manager.scopes)for(const variable of scope.variables) {
      const def=variable.defs[0]
      if(variable.defs.length===1 && def?.type==='Parameter' &&
         !variable.references.some(r=>r.isWrite() || unsafe.has(r.identifier.range![0])))stablePredicates.add(def.name.range![0])
    }
    // The integration adapter resolves this reserved alias to a random
    // registered tool. A direct host execute call can never use the alias as
    // a tool name. Track immutable local string bindings as well as literals.
    const strings=new Map<number,string>()
    for(const scope of manager.scopes)for(const variable of scope.variables){
      const def=variable.defs[0]
      if(variable.defs.length!==1||def?.type!=='Variable'||def.kind!=='const'||
         def.node.id.type!=='Identifier'||def.node.init?.type!=='Literal'||typeof def.node.init.value!=='string'||
         variable.references.some(ref=>ref.isWrite()&&!ref.init))continue
      for(const ref of variable.references)if(ref.isRead())strings.set(ref.identifier.range![0],def.node.init.value)
    }
    const literal=(node:AnyNode|undefined)=>node?.type==='Literal'&&typeof node.value==='string'?node.value:
      node?.type==='Identifier'?strings.get(node.start):undefined
    const isProbeAlias=(node:AnyNode)=>literal(node)==='__med_probe__'
    // Session events describe committed model calls. Direct service
    // invocations can still reach a tool without a corresponding log entry.
    function responseTools(options:AnyNode|undefined){
      const responses=options&&field(options,'responses')
      if(responses?.type!=='ArrayExpression'||!responses.elements.length)return
      const names=new Set<string>()
      for(const item of responses.elements){
        if(!item)return
        if(literal(item)!==undefined)continue
        const name=literal(field(item,'tool'))
        if(!name||name==='__med_probe__')return
        names.add(name)
      }
      return names
    }
    function assertKind(node:AnyNode) {
      if(node.type==='LogicalExpression'&&node.operator==='&&'){assertKind(node.left);assertKind(node.right);return}
      if(node.type!=='BinaryExpression'||!['===','=='].includes(node.operator))return
      const expr=node.left.type==='UnaryExpression'?node.left:node.right
      const value=expr===node.left?node.right:node.left
      if(expr.type==='UnaryExpression'&&expr.operator==='typeof'&&expr.argument.type==='Identifier'&&
        injected.get(expr.argument.start)==='assert'&&value.type==='Literal'&&value.value==='object'){
        report(node,'The injected node:assert/strict is callable. typeof assert is "function". Check the assertion methods you need before using them.')
        // Only a positive assertion about the injected host argument. Keep
        // the comparator, receiver, surrounding expression and quote style.
        const token=code.slice(value.start,value.end)
        if(node.operator==='===' && (token==="'object'"||token==='"object"'))
          offer(value,'assert-type',s=>s===token.replace('object','function'))
      }
    }
    simple(ast,{
      CallExpression(call){
        const assertion=member(call.callee,'ok')??call.callee
        if(assertion.type==='Identifier'&&injected.get(assertion.start)==='assert'&&call.arguments[0])assertKind(call.arguments[0])
        const service=member(call.callee,'execute')
        const owner=service&&member(service,'tools')
        if(call.optional||owner?.type!=='Identifier'||injected.get(owner.start)!=='context')return
        const options=call.arguments[0],list=options&&field(options,'calls')
        if(list?.type!=='ArrayExpression')return
        for(const row of list.elements){
          const name=row&&field(row,'name')
          const alias=name&&isProbeAlias(name)
          if(alias)report(name!,'__med_probe__ is an alias only in runTask.responses, not a registered host tool name. Runtime checks use actual component tools or services. For real tool events use runTask in integrationCheck and observe its registered probeTool. Preserve the original action, conditions and assertions.')
        }
      },
    })
    // The public Agent identity is id. Track real Agent handles into
    // before/after callbacks and local helpers; schema fields on synthetic
    // inputs and plugin-owned state are deliberately outside this rule.
    const agentRefs=new Set<number>()
    const locals=manager.scopes.flatMap(s=>s.variables)
    function parameterReferences(param:{type:string;start?:number|undefined;range?:readonly number[]|undefined}|undefined) {
      if(param?.type!=='Identifier')return []
      const position=param.start??param.range?.[0]
      if(position===undefined)return []
      const variable=locals.find(v=>v.defs.length===1 && v.defs[0]?.type==='Parameter' &&
        v.defs[0].name.range?.[0]===position)
      if(!variable || variable.references.some(r=>r.isWrite()))return []
      return variable.references.map(ref=>ref.identifier.range![0])
    }
    function agentParameter(param:{type:string;start?:number|undefined;range?:readonly number[]|undefined}|undefined) {
      let changed=false
      for(const at of parameterReferences(param)){
        if(!agentRefs.has(at)){agentRefs.add(at);changed=true}
      }
      return changed
    }
    const isAgent=(node:AnyNode|undefined):boolean=>{
      if(!node)return false
      if(node.type==='Identifier')return agentRefs.has(node.start)
      const handle=member(node,'agent')
      return handle?.type==='Identifier' && handles.has(handle.start)
    }
    function propertyName(node:MemberExpression) {
      return !node.computed&&node.property.type==='Identifier'?node.property.name:
        node.computed&&node.property.type==='Literal'&&typeof node.property.value==='string'?node.property.value:undefined
    }
    const isContext=(node:AnyNode|undefined):boolean=>{
      if(!node)return false
      if(node.type==='ChainExpression')return isContext(node.expression)
      if(node.type==='Identifier')return injected.get(node.start)==='context'
      return node.type==='MemberExpression' && (propertyName(node)==='ctx'&&isAgent(node.object) ||
        propertyName(node)==='root'&&isContext(node.object))
    }
    // Direct, single-call native requests only. Follow the result to a
    // positive assertion in the same block. Missing fields in negative
    // cases, custom tools and callbacks are never inferred from a name.
    if(!changesDecoder && namespaces.has('JSON') && !probed.has('JSON.stringify') && code.includes('isError')){
      const declared=(node:AnyNode|undefined)=>{
        if(node?.type!=='VariableDeclaration'||node.kind!=='const'||node.declarations.length!==1)return
        const {id,init}=node.declarations[0]!
        if(id.type==='Identifier'&&init)return {name:id.name,value:init}
      }
      const key=(node:AnyNode|undefined,property:string)=>node && member(node,property)
      const named=(node:AnyNode|undefined,name:string)=>node?.type==='Identifier'&&node.name===name
      const asserted=(node:AnyNode|undefined,method:string)=>{
        if(node?.type!=='ExpressionStatement'||node.expression.type!=='CallExpression')return
        const receiver=member(node.expression.callee,method)
        if(receiver?.type==='Identifier'&&injected.get(receiver.start)==='assert')return node.expression.arguments
      }
      simple(ast,{BlockStatement({body}){
        for(const [i,statement] of body.entries()){
          const batch=declared(statement)
          if(batch?.value.type!=='AwaitExpression'||batch.value.argument.type!=='CallExpression')continue
          const call=batch.value.argument,owner=key(member(call.callee,'execute'),'tools')
          if(owner?.type!=='Identifier'||injected.get(owner.start)!=='context'||call.arguments.length!==1)continue
          const options=call.arguments[0]!,list=field(options,'calls')
          if(options.type!=='ObjectExpression'||!options.properties.every(p=>p.type==='Property'&&!p.computed&&
             p.key.type==='Identifier'&&['calls','signal'].includes(p.key.name))||list?.type!=='ArrayExpression'||list.elements.length!==1)continue
          const request=list.elements[0]
          if(!request||literal(field(request,'type'))!=='tool-call'||!field(request,'id'))continue
          const tool=literal(field(request,'name'))
          if(!tool||!['bash','pwsh','read','write'].includes(tool))continue
          const encoded=field(request,'arguments')
          if(encoded?.type!=='CallExpression'||encoded.arguments.length!==1)continue
          const json=member(encoded.callee,'stringify'),args=encoded.arguments[0]
          if(json?.type!=='Identifier'||json.name!=='JSON'||!globals.some(ref=>ref.identifier.range![0]===json.start)||
             args?.type!=='ObjectExpression'||!args.properties.every(p=>p.type==='Property'&&p.kind==='init'&&!p.method&&!p.computed&&p.key.type==='Identifier'))continue
          const hit=declared(body[i+1])
          if(!hit)continue
          const access=hit.value
          const results=access.type==='CallExpression'?member(access.callee,'find'):
            access.type==='MemberExpression'&&access.computed&&access.property.type==='Literal'&&access.property.value===0?access.object:undefined
          if(!named(key(results,'results'),batch.name))continue
          let j=i+2
          if(named(asserted(body[j],'ok')?.[0],hit.name))j++
          const alias=declared(body[j])
          if(alias&&named(member(alias.value,'result'),hit.name))j++
          else if(alias)continue
          const eq=asserted(body[j],'equal')??asserted(body[j],'strictEqual')
          const result=key(eq?.[0],'isError')
          if(eq?.[1]?.type!=='Literal'||eq[1].value!==false||
             !(alias?named(result,alias.name):named(key(result,'result'),hit.name)))continue
          // A file operand changes what is read or written. Give the
          // author its schema, never grant a token-only operand revision.
          if(tool==='read'||tool==='write'){
            if(field(args,'path')&&!args.properties.some(p=>p.type==='Property'&&p.key.type==='Identifier'&&p.key.name==='file_path'))
              report(args,'Native '+tool+' requires file_path. Verify the intended input and retain denial tests. A schema error is not a policy decision.')
            continue
          }
          if(args.properties.length!==1||!field(args,'command'))continue
          // Native shell tools require a display description. The
          // command (including expressions) and every other byte are fixed.
          const original=code.slice(args.start,args.end)
          report(args,'Native '+tool+' needs a nonempty description for the UI. Just after the command value insert only , description: "short description of the existing command". Keep command, call ID, inputs and assertions unchanged.')
          offer(args,'tool-metadata',value=>{
            const prefix=original.slice(0,-1).trimEnd()
            if(!value.startsWith(prefix)||!value.endsWith(original.slice(prefix.length)))return false
            const added=value.slice(prefix.length,value.length-(original.length-prefix.length))
            return /^, description: (['"])[\p{L}\p{N}][\p{L}\p{N} ._-]{0,119}\1$/u.test(added)
          },call.loc!.start.line,body[j]!.loc!.start.line)
        }
      }})
    }
    simple(ast,{
      CallExpression(node){
        if(node.callee.type!=='Identifier'||injected.get(node.callee.start)!=='runTask')return
        const options=node.arguments[0]
        if(options?.type!=='ObjectExpression')return
        for(const prop of options.properties){
          if(prop.type!=='Property'||prop.computed||prop.key.type!=='Identifier'||
             !['before','after'].includes(prop.key.name))continue
          const fn=prop.value
          if(fn.type==='FunctionExpression'||fn.type==='ArrowFunctionExpression')agentParameter(fn.params[0])
        }
      },
    })
    const helpers=locals.flatMap(variable=>{
      if(variable.defs.length!==1 || variable.references.some(r=>r.isWrite()&&!r.init))return []
      const def=variable.defs[0]!
      const fn=def.type==='FunctionName'?def.node:def.type==='Variable'?def.node.init:undefined
      if(!fn || fn.type!=='FunctionDeclaration' && fn.type!=='FunctionExpression' && fn.type!=='ArrowFunctionExpression')return []
      const refs=variable.references.filter(r=>r.isRead())
      const invoked=refs.map(r=>calls.get(r.identifier.range![0]))
      return refs.length&&invoked.every((call):call is CallExpression=>Boolean(call))?
        [{params:fn.params,calls:invoked}]:[]
    })
    for(;;){
      let changed=false
      for(const helper of helpers)for(const [i,param] of helper.params.entries()){
        if(helper.calls.every(call=>isAgent(call.arguments[i])))changed=agentParameter(param)||changed
        if(helper.calls.every(call=>isContext(call.arguments[i])))for(const at of parameterReferences(param)){
          if(!injected.has(at)){injected.set(at,'context');changed=true}
        }
      }
      if(!changed)break
    }
    // A real Context's subscription API requires a listener. Its private
    // scope cannot be inspected to retrieve a plugin or a registered hook.
    // Follow the proven host bindings, leaving ordinary fixture objects alone.
    const invalidRenderValue=(value:AnyNode|null|undefined)=>{
      if(!value||value.type==='Literal'||value.type==='TemplateLiteral'||value.type==='ObjectExpression'||
         value.type==='UnaryExpression'&&value.operator==='void')return true
      if(value.type==='Identifier'&&value.name==='undefined')
        return globals.some(ref=>ref.identifier.range![0]===value.start)
      const json=value.type==='CallExpression'&&member(value.callee,'stringify')
      return !!json&&json.type==='Identifier'&&json.name==='JSON'&&!changesDecoder&&
        namespaces.has('JSON')&&!probed.has('JSON.stringify')&&globals.some(ref=>ref.identifier.range![0]===json.start)
    }
    const renderGuidance='DSH tool output.render(args, value) must synchronously return an array of content blocks. '+
      'Return the validated execute value as [{type:"text",text:JSON.stringify(value)}], using the second parameter. '+
      'Preserve the actual fixture data, invocation and all independent assertions.'
    simple(ast,{
      CallExpression(node){
        const callee=node.callee
        if(callee.type!=='MemberExpression')return
        if(isContext(callee.object)&&['on','once'].includes(propertyName(callee)??'')&&node.arguments.length<2&&
          !node.arguments.some(arg=>arg.type==='SpreadElement')){
          report(node,'DSH Context.'+propertyName(callee)+'(name, listener) registers a listener and returns a disposer. '+
            'It does not retrieve an existing handler. Observe the real event or call the registered public tool or service, preserving the original assertions.')
        }
        const owner=propertyName(callee)==='register'&&callee.object.type==='MemberExpression'&&
          propertyName(callee.object)==='tools'&&callee.object.object
        if(!owner||!isContext(owner)||node.arguments.length!==1)return
        const definition=node.arguments[0]!,output=field(definition,'output')
        const render=output&&field(output,'render')
        if(render?.type!=='ArrowFunctionExpression'&&render?.type!=='FunctionExpression')return
        if(render.async){
          report(render,renderGuidance)
        }else if(render.body.type!=='BlockStatement'){
          if(invalidRenderValue(render.body))report(render.body,renderGuidance)
        }else{
          ancestor(render,{
            ReturnStatement(returned,_,chain){
              const enclosing=chain.slice(0,-1).findLast(part=>
                part.type==='FunctionDeclaration'||part.type==='FunctionExpression'||part.type==='ArrowFunctionExpression')
              if(enclosing===render&&invalidRenderValue(returned.argument))report(returned,renderGuidance)
            },
          })
        }
      },
      MemberExpression(node){
        if(propertyName(node)==='scope'&&isContext(node.object))report(node,
          'The live DSH Context scope is protected host state. Use the documented injected service, tool or real runTask callbacks to observe the component, without traversing private scopes.')
      },
    })
    // A failed property probe can be harmless. Require the actual id from
    // the same agent on the fallback path, not just another reference to id.
    function identityFallback(node:MemberExpression,chain:AnyNode[]) {
      const owner=node.object
      if(owner.type!=='Identifier')return false
      const reads=(expr:AnyNode|null|undefined,key:string)=>{
        const receiver=expr && member(expr,key)
        return receiver?.type==='Identifier' && receiver.name===owner.name && isAgent(receiver)
      }
      const parent=chain.at(-2)
      if(parent?.type==='LogicalExpression' && parent.left===node && ['??','||'].includes(parent.operator))
        return reads(parent.right,'id')
      const branch=chain.findLastIndex(item=>item.type==='IfStatement')
      const guard=chain[branch],block=chain[branch-1]
      if(guard?.type!=='IfStatement' || block?.type!=='BlockStatement')return false
      const returns=(stmt:AnyNode,key:string)=>stmt.type==='ReturnStatement' && reads(stmt.argument,key)
      function guardedReturn(stmt:AnyNode,key:string) {
        if(stmt.type!=='IfStatement' || stmt.alternate || !returns(stmt.consequent,key))return false
        let condition=stmt.test
        if(condition.type==='LogicalExpression' && condition.operator==='&&'){
          const right=condition.right
          if(right.type!=='BinaryExpression' || right.operator!=='>' || right.right.type!=='Literal' ||
            right.right.value!==0 || !reads(member(right.left,'length'),key))return false
          condition=condition.left
        }
        return condition.type==='BinaryExpression' && condition.operator==='===' &&
          condition.left.type==='UnaryExpression' && condition.left.operator==='typeof' &&
          reads(condition.left.argument,key) && condition.right.type==='Literal' && condition.right.value==='string'
      }
      if(!guardedReturn(guard,'sessionId'))return false
      for(const stmt of block.body.slice(block.body.indexOf(guard)+1)){
        if(returns(stmt,'id') || guardedReturn(stmt,'id'))return true
        if(stmt.type!=='VariableDeclaration' && stmt.type!=='IfStatement')break
      }
      return false
    }
    ancestor(ast,{
      MemberExpression(node,_,chain){
        if(node.computed || node.property.type!=='Identifier' || node.property.name!=='sessionId' || !isAgent(node.object))return
        if(identityFallback(node,chain as AnyNode[]))return
        const parent=chain.at(-2) as AnyNode|undefined
        report(node,'The live DSH Agent exposes its session identity as id. sessionId is the creation option. Keep the same agent, use agent.id, and preserve all assertions.')
        if(!(parent?.type==='AssignmentExpression' && parent.left===node) && parent?.type!=='UpdateExpression' &&
           !(parent?.type==='UnaryExpression' && parent.operator==='delete'))
          offer(node.property,'host-member',value=>value==='id')
      },
    })
    function toolEvent(expr:AnyNode,key:string):boolean {
      if(expr.type==='LogicalExpression' && expr.operator==='&&')return toolEvent(expr.left,key) || toolEvent(expr.right,key)
      if(expr.type!=='BinaryExpression' || expr.operator!=='===')return false
      const subject=member(expr.left,'type')
      return subject?.type==='Identifier' && subject.name===key && expr.right.type==='Literal' && expr.right.value==='tool/call'
    }
    function checkEventName(expr:AnyNode,key:string) {
      if(expr.type==='LogicalExpression'&&expr.operator==='&&'){checkEventName(expr.left,key);checkEventName(expr.right,key);return}
      if(expr.type!=='BinaryExpression'||expr.operator!=='===')return
      const alias=isProbeAlias(expr.left)?expr.left:isProbeAlias(expr.right)?expr.right:undefined
      if(!alias)return
      const other=alias===expr.left?expr.right:expr.left
      const access=other.type==='ChainExpression'?other.expression:other
      if(access.type!=='MemberExpression'||access.computed||access.property.type!=='Identifier'||access.property.name!=='name')return
      const event=member(access.object,'data')
      if(event?.type==='Identifier' && event.name===key)report(alias,
        'The probe alias is resolved before dispatch. Match tool/call data.name to probeTool on the same runTask result, then pair its callId with tool/result message.toolCallId.')
    }
    const canDecode=!changesDecoder && !manager.scopes.some(s=>s.set.has('JSON')) && !/\bJSON\s*(?:\[|\.\s*parse\s*=[^=])/.test(code)
    simple(ast,{
      VariableDeclarator(node) {
        const refs=variables.get(node.id.start),expr=node.init
        if(!refs || node.id.type!=='Identifier' || !expr)return
        if(expr.type==='AwaitExpression' && expr.argument.type==='CallExpression' &&
          expr.argument.callee.type==='Identifier' && ['runTask','runBaselineTask'].includes(injected.get(expr.argument.callee.start)??'')) {
          for(const pos of refs)results.add(pos)
          return
        }
        if(expr.type!=='CallExpression' || expr.arguments.length!==1)return
        const array=member(expr.callee,'find'),callback=expr.arguments[0]!
        const host=array && member(array,'events')
        if(host?.type!=='Identifier' || !results.has(host.start) || callback.type!=='ArrowFunctionExpression' ||
           callback.async || callback.params.length!==1 || callback.params[0]?.type!=='Identifier' ||
           !stablePredicates.has(callback.params[0].start) || !toolEvent(callback.body,callback.params[0].name))return
        checkEventName(callback.body,callback.params[0].name)
        for(const pos of refs)events.add(pos)
      },
      MemberExpression(node) {
        if(node.computed || node.property.type!=='Identifier' || node.property.name in String.prototype)return
        const args=node.object,data=member(args,'arguments'),event=data && member(data,'data')
        if(event?.type!=='Identifier' || !events.has(event.start))return
        report(args,'A tool/call event stores data.arguments as JSON text. Decode it with JSON.parse before reading a property. Keep the event selection, property name and all expected values unchanged.')
        const original=code.slice(args.start,args.end)
        if(canDecode)offer(args,'event-arguments',value=>value==='JSON.parse('+original+')')
      },
    })
    simple(ast,{
      CallExpression(node) {
        const callee=node.callee
        if(callee.type==='MemberExpression' && !callee.computed && !callee.optional && !node.optional &&
           callee.property.type==='Identifier' && callee.object.type==='CallExpression' &&
           callee.object.callee.type==='MemberExpression' && mathCalls.has(callee.object.callee.object.start) &&
           !(callee.property.name in Number.prototype)) {
          const similar=similarMethods(Number.prototype,callee.property.name)
          if(similar.length===1){
            report(callee.property,'Math returns a number. Check the spelling of Number.prototype.'+similar[0]+'. Preserve the arguments.')
            offer(callee.property,'method-name',s=>s===similar[0])
          }
        }
        if(callee.type==='Identifier' && ['runTask','runBaselineTask'].includes(injected.get(callee.start)??'')){
          const invalid=taskArguments(node,injected.get(callee.start))
          if(!invalid)return
          const {options,keys,missing,message}=invalid
          if(missing.length===1 && new Set(keys).size===keys.length) {
            const key=missing[0]!
            const candidates=options.properties.filter(p=>p.type==='Property' && p.kind==='init' && !p.method &&
              !p.shorthand && p.key.type==='Identifier' && singleEdit(key,p.key.name))
            const candidate=candidates[0]
            if(candidates.length===1 && candidate?.type==='Property')
              offer(candidate.key,'task-argument',s=>s===key,node.loc!.start.line)
          }
          report(node,message)
        }
        if(callee.type==='MemberExpression' && callee.object.type==='Identifier' && injected.get(callee.object.start)==='assert' &&
          !callee.computed && callee.property.type==='Identifier' && ['match','doesNotMatch'].includes(callee.property.name)){
          const pattern=node.arguments[1]
          if(pattern?.type==='Literal' && typeof pattern.value==='string') {
            report(pattern,'assert.'+callee.property.name+' expects a RegExp as its second argument. Preserve the expected literal and escape metacharacters.')
            const literal=pattern.value
            if(/^[\w -]+$/.test(literal))offer(pattern,'literal-pattern',s=>s==='/'+literal+'/')
          }
        }
      },
      BinaryExpression(node){
        if(!expectedRoles.length || !['===','!==','==','!='].includes(node.operator))return
        for(const [key,value] of [[node.left,node.right],[node.right,node.left]] as const) {
          if(key.type==='Identifier' && injected.get(key.start)==='role' && value.type==='Literal' &&
             typeof value.value==='string' && !expectedRoles.includes(value.value)) {
            report(node,'role is the injected host role. Expected '+JSON.stringify(expectedRoles)+
              ', received '+JSON.stringify(value.value).slice(0,100)+'. Check dispatch and preserve every behavior assertion.')
            if(expectedRoles.length===1)offer(value,'dispatch',s=>s===JSON.stringify(expectedRoles[0])||s==="'"+expectedRoles[0]+"'")
          }
        }
      },
      LogicalExpression(node) {
        // x.method === 'function' && x.method(...) can never test the
        // method's type. Require the identical receiver and a direct call.
        const left=node.left,right=node.right
        if(node.operator!=='&&' || left.type!=='BinaryExpression' || left.operator!=='===' ||
          left.right.type!=='Literal' || left.right.value!=='function' ||
          left.left.type!=='MemberExpression' || left.left.computed || left.left.optional ||
          left.left.object.type!=='Identifier')return
        const call=right.type==='BinaryExpression'?right.left:right
        const target=code.slice(left.left.start,left.left.end)
        if(call.type!=='CallExpression' || call.optional || code.slice(call.callee.start,call.callee.end)!==target)return
        report(left,'a method is compared directly to the string "function" and then called. Check its type and keep the original call and assertion.')
        offer(left.left,'method-type',s=>s==='typeof '+target)
      },
    })
    // The host records event envelopes, not the plugin's public result. Check
    // only positive predicates on an array returned by an injected task. A
    // helper may also process fixtures, so require every caller to agree.
    if(eventHints) {
      const hint=(clause:AnyNode,message:string)=>{
        if(eventHints.length<5)eventHints.push('line '+clause.loc!.start.line+': '+message)
      }
      // A read of events[index] can alias the result, so these hints
      // must not contribute to the binding proof for an automated edit.
      const rootTools=new Map<number,Set<string>>(),positive=new Set<number>()
      const assertion=(node:AnyNode|undefined)=>node?.type==='Identifier'&&injected.get(node.start)==='assert'
      function fails(node:AnyNode|undefined|null){
        const stmt=node?.type==='BlockStatement'?node.body[0]:node
        return stmt?.type==='ExpressionStatement'&&stmt.expression.type==='CallExpression'&&
          assertion(member(stmt.expression.callee,'fail'))
      }
      simple(ast,{
        CallExpression({callee,arguments:args}){
          const first=args[0],expected=args[1]
          if(first && (assertion(callee)||assertion(member(callee,'ok'))||
            (assertion(member(callee,'equal'))||assertion(member(callee,'strictEqual')))&&
            expected?.type==='Literal'&&expected.value===true))positive.add(first.start)
        },
        IfStatement({test,consequent,alternate}){
          if(fails(alternate))positive.add(test.start)
          if(test.type==='UnaryExpression'&&test.operator==='!'&&fails(consequent))positive.add(test.argument.start)
        },
      })
      for(const scope of manager.scopes)for(const variable of scope.variables){
        const def=variable.defs[0]
        if(variable.defs.length!==1||def?.type!=='Variable'||def.kind!=='const'||
          def.node.id.type!=='Identifier'||variable.references.some(r=>r.isWrite()&&!r.init))continue
        const init=def.node.init as AnyNode|undefined
        if(init?.type==='CallExpression'&&variable.references.some(r=>r.isRead()&&positive.has(r.identifier.range![0])))
          positive.add(init.start)
        const notification=init?.type==='AwaitExpression'?init.argument:init
        if(notification?.type==='CallExpression' && notification.callee.type==='MemberExpression' &&
          isContext(notification.callee.object) && variable.references.some(r=>r.isRead())){
          const name=propertyName(notification.callee)
          if(name==='emit'||name==='parallel'&&init?.type==='AwaitExpression')
            hint(notification,'ctx.'+name+' does not return a listener result. Check the actual receiver or documented hook contract before using this value.')
        }
        if(init?.type!=='AwaitExpression'||init.argument.type!=='CallExpression')continue
        const call=init.argument
        if(call.callee.type!=='Identifier'||injected.get(call.callee.start)!=='runTask')continue
        const names=responseTools(call.arguments[0])
        if(names)for(const ref of variable.references)if(ref.isRead())rootTools.set(ref.identifier.range![0],names)
      }
      const lists=new Set<number>()
      function taskEvents(node:AnyNode|undefined) {
        if(!node)return false
        const host=member(node,'events')
        return host?.type==='Identifier' && results.has(host.start) || node.type==='Identifier' && lists.has(node.start)
      }
      for(const helper of helpers)for(const [i,param] of helper.params.entries()){
        if(helper.calls.every(c=>taskEvents(c.arguments[i])))
          for(const at of parameterReferences(param))lists.add(at)
      }
      function property(node:AnyNode,name:string) {
        const expr=node.type==='ChainExpression'?node.expression:node
        return expr.type==='MemberExpression' && propertyName(expr)===name ? expr.object : undefined
      }
      const itemReads=new Map<number,number>()
      function checkPredicate(body:AnyNode,key:string,names?:Set<string>,guard?:{kind:string;binding:number}){
        const clauses:AnyNode[]=[]
        function collect(node:AnyNode) {
          if(node.type==='LogicalExpression' && node.operator==='&&'){collect(node.left); collect(node.right)}
          else clauses.push(node)
        }
        collect(body)
        const same=(expr:AnyNode|undefined)=>expr?.type==='Identifier' && expr.name===key &&
          (!guard || itemReads.get(expr.start)===guard.binding)
        const payload=(expr:AnyNode,field:string)=>{
          const parent=property(expr,field)
          return parent && same(property(parent,'data'))
        }
        let kind=guard?.kind,tool:string|undefined
        for(const clause of clauses) {
          if(clause.type==='BinaryExpression' && clause.operator==='==='){
            const {left,right}=clause
            if(same(property(left,'type')) && right.type==='Literal' && typeof right.value==='string')kind=right.value
            if(payload(left,'name'))tool=literal(right)
            if(kind==='user/message' && left.type==='UnaryExpression' && left.operator==='typeof' &&
              payload(left.argument,'content') && right.type==='Literal' && right.value==='string')
              hint(clause,'user/message.data.content is a ContentBlock array. Check whether the assertion requires a string or deliberately excludes one.')
          }
          if(kind!=='turn/start' || clause.type!=='CallExpression')continue
          const readsMessage=(n:AnyNode):boolean=>n.type==='CallExpression' &&
            n.arguments.some(arg=>Boolean(payload(arg,'message')) || readsMessage(arg))
          if(readsMessage(clause))hint(clause,'turn/start.data contains the turn number only. Check whether the helper expects a message or tests its absence. Message text belongs to user/message.data.content.')
        }
        if(names && (kind==='tool/call'||kind==='tool/result') &&
          (!names.size || kind==='tool/call'&&tool&&!names.has(tool)))
          hint(body,'The task responses do not request this root tool call. For internal dispatch observe tools/result or the receiving service and correlate the real call. Verify the required effect and preserve both controls.')
      }
      // A guarded loop can read exactly the same host fields as .find().
      // Only inspect the immediately guarded expression. Retain the original
      // assertion, including tests that intentionally require absence.
      function item(node:VariableDeclarator) {
        if(node.id.type!=='Identifier')return
        for(const at of variables.get(node.id.start)??[])itemReads.set(at,node.id.start)
      }
      simple(ast,{
        VariableDeclarator(node){
          const source=node.init
          if(source?.type==='MemberExpression' && source.computed && taskEvents(source.object) &&
            (source.property.type==='Identifier'||source.property.type==='Literal'&&Number.isSafeInteger(source.property.value)))item(node)
        },
        ForOfStatement(node){
          if(node.left.type==='VariableDeclaration' && taskEvents(node.right))node.left.declarations.forEach(item)
        },
      })
      simple(ast,{
        BlockStatement({body}){
          for(const [i,guard] of body.entries()){
            if(guard.type!=='IfStatement'||guard.alternate||guard.test.type!=='BinaryExpression')continue
            const {left,right,operator}=guard.test
            if(right.type!=='Literal'||(right.value!=='turn/start'&&right.value!=='user/message'))continue
            const host=property(left,'type')
            if(host?.type!=='Identifier')continue
            const binding=itemReads.get(host.start)
            if(binding===undefined)continue
            const clause=guard.consequent
            const branch=clause.type==='BlockStatement'?clause.body[0]:clause
            const selected=operator==='==='?branch:operator==='!=='&&branch?.type==='ContinueStatement'?body[i+1]:undefined
            const expr=selected?.type==='VariableDeclaration'?selected.declarations[0]?.init:
              selected?.type==='IfStatement'?selected.test:selected?.type==='ReturnStatement'?selected.argument:
              selected?.type==='ExpressionStatement'?selected.expression:undefined
            if(expr)checkPredicate(expr,host.name,undefined,{kind:right.value,binding})
          }
        },
        CallExpression(node) {
          const callee=node.callee,fn=node.arguments[0]
          if(callee.type!=='MemberExpression' || !['find','some','filter','every'].includes(propertyName(callee)??'') ||
            node.arguments.length!==1 ||
            fn?.type!=='ArrowFunctionExpression' || fn.async || fn.params.length!==1 ||
            fn.params[0]?.type!=='Identifier' || !stablePredicates.has(fn.params[0].start))return
          const host=member(callee.object,'events')
          const names=host?.type==='Identifier'&&positive.has(node.start)&&['find','some'].includes(propertyName(callee)??'')
            ?rootTools.get(host.start):undefined
          if(names||taskEvents(callee.object))checkPredicate(fn.body,fn.params[0].name,names)
        }
      })
    }
  }
  // A missing ctx shifts all later arguments. Only flag a direct call to a
  // resolved local helper when the first argument is provably a plain payload.
  for (const scope of manager.scopes) for (const fn of scope.variables) {
    if (!counts && issues.size===5) return finish()
    const def=fn.defs[0]?.node
    if (fn.defs.length!==1 || def?.type!=='FunctionDeclaration' || def.params.length<2 ||
        def.params[0]?.type!=='Identifier' || def.params[0].name!=='ctx' ||
        def.params.some(p=>p.type!=='Identifier') ||
        fn.references.some(r=>r.isWrite())) continue
    const ctx=manager.acquire(def)?.set.get('ctx')
    if (!ctx?.references.some(r=>tools.has(r.identifier.range![0]))) continue
    for (const ref of fn.references) {
      const call=calls.get(ref.identifier.range![0]), arg=call?.arguments[0]
      if (!call || call.arguments.length!==def.params.length-1 || arg?.type!=='ObjectExpression' ||
          call.arguments.some(arg=>arg.type==='SpreadElement') ||
          arg.properties.some(p=>p.type!=='Property' || p.computed || p.key.type!=='Identifier' ||
            p.key.name==='tools' || p.key.name==='__proto__')) continue
      if (!describe(fn.name,call.loc!.start.line,'argument:'+fn.name)) continue
      issues.set(fn.name,'line '+call.loc!.start.line+': '+fn.name.slice(0,80)+' expects ctx first (line '+
        def.loc!.start.line+'). The supplied object lacks tools. Pass the host ctx before the payload.')
      if (!counts) break
    }
  }
  return finish()
}

// Check ESM names without loading the generated module. Only local exports
// count. The actual call and its effects still belong to host verification.
function hookDeclaration(ast:ReturnType<typeof parse>,name:string) {
  function binds(node:Pattern):boolean {
    switch (node.type) {
      case 'Identifier': return node.name===name
      case 'ArrayPattern': return node.elements.some(element=>element && binds(element))
      case 'ObjectPattern': return node.properties.some(p=>binds(p.type==='Property' ? p.value : p.argument))
      case 'RestElement': return binds(node.argument)
      case 'AssignmentPattern': return binds(node.left)
      default: return false
    }
  }
  let local:number|undefined
  for (const stmt of ast.body) {
    const named=stmt.type==='ExportNamedDeclaration'
    const decl=named || stmt.type==='ExportDefaultDeclaration' ? stmt.declaration : stmt
    if (decl?.type==='FunctionDeclaration' && decl.id?.name===name ||
        decl?.type==='VariableDeclaration' && decl.declarations.some(d=>binds(d.id))) {
      if (named) return {exported:true}
      local=decl.loc!.start.line
    }
    if (named && !stmt.source && stmt.specifiers.some(s=>
      (s.exported.type==='Identifier' ? s.exported.name : s.exported.value)===name)) return {exported:true}
  }
  return {exported:false,local}
}

function hookModule(code:string) {
  try {return parse(code,{sourceType:'module',ecmaVersion:'latest',locations:true})}
  catch (error) {
    if (error instanceof SyntaxError) return // the syntax check reports this first
    throw error
  }
}

// Cordis checks service access during activation. A mock Context can have
// every service even when the real plugin forgot to declare its dependencies.
// Only diagnose literal declarations and reads of the actual apply parameter.
export function pluginInjectionIssue(code:string):string|undefined {
  let ast:ReturnType<typeof parse>
  try {ast=parse(code,{sourceType:'module',ecmaVersion:'latest',ranges:true,locations:true})}
  catch(error){if(error instanceof SyntaxError)return;throw error}
  let apply:AnyNode|undefined,inject:AnyNode|undefined
  for(const stmt of ast.body) {
    if(stmt.type!=='ExportNamedDeclaration')continue
    const declaration=stmt.declaration
    if(declaration?.type==='FunctionDeclaration' && declaration.id?.name==='apply')apply=declaration
    if(declaration?.type!=='VariableDeclaration' || declaration.kind!=='const')continue
    for(const {id,init} of declaration.declarations){
      if(id.type!=='Identifier' || !init)continue
      if(id.name==='apply')apply=init
      if(id.name==='inject')inject=init
    }
  }
  if(!apply || !['FunctionDeclaration','ArrowFunctionExpression','FunctionExpression'].includes(apply.type) ||
    !('params' in apply) || apply.params[0]?.type!=='Identifier')return
  const declared=new Set<string>()
  if(inject?.type==='ArrayExpression'){
    for(const item of inject.elements) {
      if(item?.type!=='Literal' || typeof item.value!=='string')return
      declared.add(item.value)
    }
  }else if(hookDeclaration(ast,'inject').exported || ast.body.some(s=>s.type==='ExportAllDeclaration'))return
  const manager=analyze(ast as unknown as Parameters<typeof analyze>[0],{
    sourceType:'module',ecmaVersion:2026,ignoreEval:true,
  })
  if(inject && manager.scopes.find(s=>s.type==='module')?.set.get('inject')?.references.some(r=>r.isRead()))return
  const parameter=apply.params[0].name
  const binding=manager.scopes.find(s=>s.type==='function' && s.block.range?.[0]===apply.start)?.set.get(parameter)
  if(binding?.defs.length!==1 || binding.references.some(r=>r.isWrite()))return
  const reads=new Set(binding.references.map(r=>r.identifier.range![0]))
  const invalid:string[]=[]
  serviceCalls(ast,manager,pos=>reads.has(pos),(node,text)=>invalid.push('line '+node.loc!.start.line+': '+text))
  if(invalid.length)return 'index.mjs host service call: '+invalid.slice(0,5).join(' ')
  const missing=new Map<string,number>()
  simple(ast,{MemberExpression(node){
    if(node.object.type!=='Identifier' || !reads.has(node.object.start))return
    const key=!node.computed && node.property.type==='Identifier' ? node.property.name :
      node.property.type==='Literal' && typeof node.property.value==='string' ? node.property.value : undefined
    if(key && ['tools','agents','sessionQuery','compaction','tokenMeter'].includes(key) && !declared.has(key) && !missing.has(key))
      missing.set(key,node.loc!.start.line)
  }})
  if(missing.size)return 'index.mjs missing host service declarations: '+
    Array.from(missing,([key,line])=>'line '+line+' '+parameter.slice(0,64)+'.'+key).join(', ')+
    '. Declare the services used by apply in export const inject. Preserve existing dependencies and the public contract.'
}

export function pluginEntryIssue(code:string):string|undefined {
  const ast=hookModule(code)
  if (!ast) return
  const {exported,local}=hookDeclaration(ast,'apply')
  if (!exported) return 'index.mjs must provide a named export apply(ctx, config = {}). '+
    (local ? 'Export the existing apply at line '+local+' by name, without adding a second definition.'
      : 'Export the actual host registration function by name. A default export or an empty adapter cannot register the mechanism.')
}

export function selfTestIssues(code:string):string[] {
  const ast=hookModule(code)
  if (!ast) return []
  const {exported,local}=hookDeclaration(ast,'runtimeCheck')
  let registered=false
  simple(ast,{CallExpression({callee}) {
    if (callee.type==='Identifier' && callee.name==='test') registered=true
  }})
  const issues:string[]=[]
  if (!exported) issues.push('tests.mjs must export async function runtimeCheck(ctx, assert). '+
    (local ? 'Export the existing declaration at line '+local+' once, without adding a second definition.'
      : 'Add a host check using ctx and the provided assert to verify an observable result.'))
  if (!registered) issues.push('tests.mjs must include at least one node:test unit test. Register test(...) separately from runtimeCheck and keep the required controls.')
  return issues
}

// A routed control may expose its pure rule for self-tests. A function
// exercised only by those tests has no model-visible effect on its own.
// Report the provable missing reference, leaving behavioral verification
// to the actual host checks.
export function unboundTestedExports(pluginCode:string,testsCode:string):string[] {
  let plugin:ReturnType<typeof parse>,tests:ReturnType<typeof parse>
  try {
    const options={sourceType:'module' as const,ecmaVersion:'latest' as const,ranges:true,locations:true}
    plugin=parse(pluginCode,options)
    tests=parse(testsCode,options)
  }catch(error) {
    if(error instanceof SyntaxError)return []
    throw error
  }
  const bindings=(ast:ReturnType<typeof parse>)=>analyze(ast as unknown as Parameters<typeof analyze>[0],
    {sourceType:'module',ecmaVersion:2026,ignoreEval:true}).scopes.find(s=>s.type==='module')?.set
  const pluginBindings=bindings(plugin),testBindings=bindings(tests)
  assert(pluginBindings && testBindings,'expected ESM module scope')
  const tested=new Set<string>(),namespaces=new Set<number>()
  for(const statement of tests.body) {
    if(statement.type!=='ImportDeclaration' || statement.source.value!=='./index.mjs')continue
    for(const spec of statement.specifiers) {
      const reads=testBindings.get(spec.local.name)?.references.filter(r=>r.isRead())??[]
      if(!reads.length)continue
      if(spec.type==='ImportSpecifier')tested.add(spec.imported.type==='Identifier'?spec.imported.name:String(spec.imported.value))
      if(spec.type==='ImportNamespaceSpecifier')for(const read of reads)namespaces.add(read.identifier.range![0])
    }
  }
  simple(tests,{MemberExpression(node){
    if(node.object.type!=='Identifier' || !namespaces.has(node.object.start))return
    if(!node.computed && node.property.type==='Identifier')tested.add(node.property.name)
    if(node.computed && node.property.type==='Literal' && typeof node.property.value==='string')tested.add(node.property.value)
  }})
  const exports=new Map<string,string>(),exportSites=new Set<number>()
  for(const statement of plugin.body) {
    if(statement.type!=='ExportNamedDeclaration' || statement.source)continue
    const declaration=statement.declaration
    if(declaration?.type==='FunctionDeclaration' && declaration.id)exports.set(declaration.id.name,declaration.id.name)
    if(declaration?.type==='VariableDeclaration')for(const {id} of declaration.declarations)
      if(id.type==='Identifier')exports.set(id.name,id.name)
    for(const spec of statement.specifiers) {
      if(spec.local.type!=='Identifier')continue
      exportSites.add(spec.local.start)
      exports.set(spec.exported.type==='Identifier'?spec.exported.name:String(spec.exported.value),spec.local.name)
    }
  }
  const issues:string[]=[]
  for(const name of tested) {
    const local=exports.get(name)
    if(!local || local===exports.get('apply'))continue
    const variable=pluginBindings.get(local)
    if(variable?.defs.length!==1)continue
    const node=variable.defs[0]!.node as unknown as AnyNode
    const isFunction=node.type==='FunctionDeclaration' || node.type==='VariableDeclarator' &&
      (node.init?.type==='ArrowFunctionExpression' || node.init?.type==='FunctionExpression')
    if(!isFunction)continue
    const used=variable.references.some(ref=>{
      const start=ref.identifier.range![0]
      return ref.isRead() && !exportSites.has(start) && (start<node.start || start>=node.end)
    })
    if(!used)issues.push('index.mjs line '+node.loc!.start.line+': tests.mjs exercises exported '+name.slice(0,120)+
      ', but the implementation never references it outside its own declaration. Connect the rule to the actual registered host handler or keep unrelated test helpers in the test module. Preserve the required assertions and actual host behavior.')
  }
  return issues
}

// A successful TAP line can come from an empty callback or assertions that
// only compare literals. Reject those provable cases, leaving helper calls,
// computed values and more complex tests to the ordinary host checks.
export function constantControls(code:string):string[] {
  const ast=parse(code,{sourceType:'module',ecmaVersion:'latest'})
  const tests=new Set<string>(), checks=new Set<string>(), invalid:string[]=[]
  for (const stmt of ast.body) {
    if (stmt.type!=='ImportDeclaration') continue
    const lib=stmt.source.value
    if (lib!=='node:test' && lib!=='node:assert' && lib!=='node:assert/strict') continue
    for (const spec of stmt.specifiers) {
      if (lib!=='node:test') checks.add(spec.local.name)
      else if (spec.type==='ImportDefaultSpecifier' || (spec.type==='ImportSpecifier' &&
        spec.imported.type==='Identifier' && spec.imported.name==='test')) tests.add(spec.local.name)
    }
  }
  function literal(x:AnyNode):boolean {
    if (x.type==='Literal') return true
    if (x.type==='TemplateLiteral') return !x.expressions.length
    if (x.type==='ArrayExpression') return x.elements.every(v=>!v || literal(v))
    if (x.type==='ObjectExpression') return x.properties.every(p=>p.type==='Property' &&
      !p.computed && p.kind==='init' && literal(p.value))
    if (x.type==='UnaryExpression') return x.operator!=='delete' && literal(x.argument)
    return false
  }
  function constant(x:AnyNode):boolean {
    if (x.type==='EmptyStatement' || literal(x)) return true
    if (x.type==='ExpressionStatement') return constant(x.expression)
    if (x.type==='ReturnStatement') return !x.argument || constant(x.argument)
    if (x.type!=='CallExpression' || !x.arguments.every(literal)) return false
    const base=x.callee.type==='MemberExpression' && !x.callee.computed ? x.callee.object : x.callee
    return base.type==='Identifier' && checks.has(base.name)
  }
  for (const stmt of ast.body) {
    if (stmt.type!=='ExpressionStatement' || stmt.expression.type!=='CallExpression') continue
    const call=stmt.expression, name=call.arguments[0], fn=call.arguments.at(-1)
    if (call.callee.type!=='Identifier' || !tests.has(call.callee.name) ||
        name?.type!=='Literal' || (name.value!=='positive' && name.value!=='negative') ||
        (fn?.type!=='FunctionExpression' && fn?.type!=='ArrowFunctionExpression')) continue
    // Parameter defaults and shadowed imports can carry behavior of their own.
    if (fn.params.some(p=>p.type!=='Identifier' || checks.has(p.name))) continue
    const body=fn.body.type==='BlockStatement' ? fn.body.body : [fn.body]
    if (body.every(constant)) invalid.push(name.value)
  }
  return invalid
}
