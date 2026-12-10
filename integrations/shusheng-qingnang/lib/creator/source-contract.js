import {posix} from 'node:path'
import {parse} from '../vendor/acorn/acorn.mjs'

const REVISION = 1
const fnTypes = new Set(['FunctionDeclaration','FunctionExpression','ArrowFunctionExpression'])
const property = n => n?.type === 'Identifier' ? n.name : n?.type === 'Literal' ? String(n.value) : undefined
const children = n => Object.entries(n).flatMap(([key,value]) => key === 'loc' ? [] : Array.isArray(value) ? value.filter(x=>x?.type).map(x=>[key,x]) : value?.type ? [[key,value]] : [])
const memberName = n => n?.type === 'MemberExpression' && (!n.computed || n.property.type === 'Literal') ? property(n.property) : undefined
const plainProperty = (n,key) => n?.type === 'ObjectExpression' ? n.properties.findLast(p=>p.type==='Property'&&!p.computed&&property(p.key)===key)?.value : undefined
const bundleReference = n => typeof n === 'string' && (n === '$bundle' || n.startsWith('$bundle/'))

/** Deterministic authoring checks only. This parser never imports or executes generated code. */
export function inspectSourceContract(spec = {}) {
  const files = new Map(Object.entries(spec.files ?? {}).map(([name,text])=>[name.replaceAll('\\','/'),text]))
  const issues = [], unchecked = new Set(), modules = new Map(), entries = [], keys = new Set()
  const add = (code,file,node,message) => {
    const line=node?.loc?.start?.line ?? 1, key=JSON.stringify([code,file,line,message])
    if(!keys.has(key)){keys.add(key);issues.push({code,file,line,message})}
  }
  const resolveFile = p => [p,p+'.js',p+'.mjs',p+'/index.js',p+'/index.mjs'].find(name=>files.has(name))
  const resolveLocal = (from,name) => name.startsWith('.') ? resolveFile(posix.normalize(posix.join(posix.dirname(from),name))) : undefined
  const virtualHelper = (from,name) => name.startsWith('.') && posix.normalize(posix.join(posix.dirname(from),name))==='creator-context.mjs'
  const addEntry = (name,phase) => {
    if(!bundleReference(name))return
    // Match createBundle's manifest exports exactly, independently of import
    // lookup: root prefers .js; composition subpaths prefer .mjs.
    const requested=name==='$bundle'?'index':name.slice('$bundle/'.length)
    const candidates=name==='$bundle'?['index.js','index.mjs']:[requested+'.mjs',requested+'.js']
    const file=candidates.find(candidate=>files.has(candidate))
    if(!file){add('MISSING_PLUGIN_ENTRY',requested,null,'The declared local plugin entry is missing from spec.files.');return}
    if(!entries.some(e=>e.file===file&&e.phase===phase))entries.push({file,phase})
  }
  for(const row of spec.customPlugins ?? [])addEntry(row?.name,row?.phase ?? 'agent')
  function rows(value,phase){if(!Array.isArray(value))return;for(const row of value){if(row?.group===true)rows(row.config,phase);else addEntry(row?.name,phase)}}
  rows(spec.composition?.agent,'agent');rows(spec.composition?.host,'host')

  function load(file){
    if(modules.has(file))return modules.get(file)
    if(!/\.(?:m?js)$/.test(file)){unchecked.add('Non-JavaScript local module: '+file);return}
    const m={file,exports:new Map(),imports:[],dependencies:[],nodes:[],functions:[],calls:[],parents:new Map(),scopes:new Map(),bindings:[],references:new Map()}
    modules.set(file,m)
    try{m.ast=parse(files.get(file),{ecmaVersion:'latest',sourceType:'module',locations:true})}catch(error){add('INVALID_SOURCE_SYNTAX',file,{loc:{start:{line:error.loc?.line??1}}},error.message);return m}
    const root={parent:null,bindings:new Map(),fn:null};m.root=root
    function bind(pattern,scope,value={}){
      if(pattern?.type==='Identifier'){const b={...value,name:pattern.name,scope,module:m};scope.bindings.set(pattern.name,b);m.bindings.push(b);return b}
      if(pattern?.type==='AssignmentPattern')return bind(pattern.left,scope,{...value,init:pattern.right})
      if(pattern?.type==='ObjectPattern')for(const p of pattern.properties){if(p.type==='Property'&&(!p.computed||p.key.type==='Literal'))bind(p.value,scope,{...value,destructure:[...(value.destructure??[]),property(p.key)]})}
      if(pattern?.type==='ArrayPattern')for(const p of pattern.elements)bind(p,scope,{})
    }
    function visit(node,scope,parent){
      if(!node)return
      m.parents.set(node,parent);m.nodes.push(node)
      if(node.type==='FunctionDeclaration'&&node.id)bind(node.id,scope,{kind:'function',node})
      if(fnTypes.has(node.type)){
        const fscope={parent:scope,bindings:new Map(),fn:node};m.functions.push(node);scope=fscope
        if(node.id)bind(node.id,scope,{kind:'function',node})
        for(const p of node.params)bind(p,scope,{kind:'parameter'})
      }else if(node.type==='BlockStatement')scope={parent:scope,bindings:new Map(),fn:scope.fn}
      m.scopes.set(node,scope)
      if(node.type==='VariableDeclarator')bind(node.id,scope,{kind:'variable',init:node.init})
      if(node.type==='ImportDeclaration'){
        const name=node.source.value,dependency=resolveLocal(file,name)
        m.imports.push({name,dependency,node});if(dependency)m.dependencies.push(dependency)
        if(!dependency&&!virtualHelper(file,name))unchecked.add((name.startsWith('.')?'Unresolved local import: ':'External dependency not inspected: ')+file+' -> '+name)
        for(const s of node.specifiers)bind(s.local,scope,{kind:'import',source:name,dependency,imported:s.type==='ImportNamespaceSpecifier'?'*':s.type==='ImportDefaultSpecifier'?'default':property(s.imported)})
      }
      if(node.type==='ExportNamedDeclaration'){
        const d=node.declaration
        if(d?.type==='FunctionDeclaration')m.exports.set(d.id.name,d)
        if(d?.type==='VariableDeclaration')for(const item of d.declarations)if(item.id.type==='Identifier')m.exports.set(item.id.name,item.id)
        for(const s of node.specifiers){m.exports.set(property(s.exported),node.source?{reexport:node.source.value,name:property(s.local)}:s.local)}
        if(node.source){const dependency=resolveLocal(file,node.source.value);if(dependency)m.dependencies.push(dependency)}
      }
      if(node.type==='ExportDefaultDeclaration')m.exports.set('default',node.declaration)
      if(node.type==='ExportAllDeclaration'){const dependency=resolveLocal(file,node.source.value);if(dependency)m.dependencies.push(dependency);unchecked.add('Wildcard re-export: '+file)}
      if(node.type==='CallExpression')m.calls.push(node)
      if(node.type==='ImportExpression'||node.type==='CallExpression'&&node.callee.type==='Identifier'&&['eval','require'].includes(node.callee.name))unchecked.add('Dynamic import or evaluation: '+file)
      for(const [,child]of children(node))visit(child,scope,node)
    }
    visit(m.ast,root,null)
    for(const dep of m.dependencies)load(dep)
    return m
  }
  for(const e of entries)load(e.file)
  const binding = (m,n) => {
    let scope=m.scopes.get(n)??m.root
    while(scope){if(scope.bindings.has(n.name))return scope.bindings.get(n.name);scope=scope.parent}
  }
  const contexts = new Set(), promiseFunctions = new Set()
  function exported(m,name,seen=new Set()){
    const key=m?.file+'#'+name;if(seen.has(key))return;seen=new Set(seen).add(key)
    const n=m?.exports.get(name)
    if(n?.reexport){
      if(virtualHelper(m.file,n.reexport)&&n.name==='taskContext')return {kind:'helper'}
      const dep=resolveLocal(m.file,n.reexport);return exported(modules.get(dep),n.name,seen)
    }
    return n ? symbol(m,n,seen) : undefined
  }
  function symbol(m,n,seen=new Set()){
    if(!n)return
    if(n.type==='ChainExpression')return symbol(m,n.expression,seen)
    if(fnTypes.has(n.type))return {kind:'function',node:n,module:m}
    if(n.type==='Identifier'){
      const b=binding(m,n);if(!b||seen.has(b))return
      seen=new Set(seen).add(b)
      if(contexts.has(b)){
        let value={kind:'context'}
        for(const name of b.destructure??[])value=memberSymbol(value,name,seen)
        return value
      }
      if(b.kind==='function')return {kind:'function',node:b.node,module:m}
      if(b.kind==='import'){
        if(virtualHelper(m.file,b.source))return b.imported==='*'?{kind:'helperNamespace'}:b.imported==='taskContext'?{kind:'helper'}:undefined
        const dep=modules.get(b.dependency)
        return b.imported==='*'?{kind:'namespace',module:dep}:exported(dep,b.imported,seen)
      }
      let value=symbol(m,b.init,seen)
      for(const name of b.destructure??[])value=memberSymbol(value,name,seen)
      return value
    }
    if(n.type==='MemberExpression'){
      const base=symbol(m,n.object,seen),name=memberName(n)
      return memberSymbol(base,name,seen)
    }
  }
  function memberSymbol(base,name,seen){
    if(base?.kind==='helperNamespace'&&name==='taskContext')return {kind:'helper'}
    if(base?.kind==='namespace')return exported(base.module,name,seen)
    if(base?.kind==='context')return {kind:'service',name}
    if(base?.kind==='service'&&base.name==='tools'&&name==='register')return {kind:'register'}
  }
  function resolveValue(m,n,seen=new Set()){
    if(n?.type!=='Identifier')return n
    const b=binding(m,n);if(!b||seen.has(b))return n
    return b.init?resolveValue(m,b.init,new Set(seen).add(b)):n
  }
  function injection(e){
    const m=modules.get(e.file);if(!m?.ast)return new Set()
    let n=m.exports.get('inject'),defaultNode=resolveValue(m,m.exports.get('default'))
    n=resolveValue(m,n??plainProperty(defaultNode,'inject'))
    if(n?.type==='ObjectExpression'){
      if(n.properties.some(p=>p.type==='SpreadElement'||p.computed)){unchecked.add('Dynamic inject declaration: '+e.file);return null}
      n=resolveValue(m,plainProperty(n,'required'))
    }
    if(n?.type==='ArrayExpression'&&n.elements.every(x=>x?.type==='Literal'&&typeof x.value==='string'))return new Set(n.elements.map(x=>x.value))
    if(n){unchecked.add('Dynamic inject declaration: '+e.file);return null}
    return new Set()
  }
  function contextParameters(m,pattern){
    if(pattern?.type==='Identifier'){const b=binding(m,pattern);return b?[b]:[]}
    if(pattern?.type==='AssignmentPattern')return contextParameters(m,pattern.left)
    if(pattern?.type==='ObjectPattern')return pattern.properties.flatMap(p=>p.type==='Property'?contextParameters(m,p.value):[])
    return []
  }
  for(const e of entries){
    const m=modules.get(e.file);if(!m?.ast)continue
    const defaultNode=resolveValue(m,m.exports.get('default'))
    const apply=exported(m,'apply')??symbol(m,plainProperty(defaultNode,'apply'))??exported(m,'default')
    if(apply?.kind==='function'){
      for(const b of contextParameters(apply.module,apply.node.params[0]))contexts.add(b)
    }
  }
  // Propagate explicit context arguments through statically resolvable local helpers.
  for(let round=0;round<modules.size*4+4;round++){
    let changed=false
    for(const m of modules.values())for(const call of m.calls){const target=symbol(m,call.callee);if(target?.kind!=='function')continue
      call.arguments.forEach((arg,index)=>{if(symbol(m,arg)?.kind==='context')for(const b of contextParameters(target.module,target.node.params[index]))if(!contexts.has(b)){contexts.add(b);changed=true}})
    }
    if(!changed)break
  }
  const isPromiseCall = (m,n) => {if(n?.type!=='CallExpression')return false;const s=symbol(m,n.callee);return s?.kind==='helper'||s?.kind==='function'&&promiseFunctions.has(s.node)}
  function promiseExpression(m,n,seen=new Set()){
    if(isPromiseCall(m,n))return true
    if(n?.type==='Identifier'){const b=binding(m,n);return !!b&&!seen.has(b)&&promiseExpression(m,b.init,new Set(seen).add(b))}
    if(n?.type==='CallExpression'&&n.callee.type==='MemberExpression'){
      if(['then','catch','finally'].includes(memberName(n.callee)))return promiseExpression(m,n.callee.object,seen)
      if(n.callee.object.type==='Identifier'&&n.callee.object.name==='Promise'&&['all','allSettled','race','any'].includes(memberName(n.callee)))return n.arguments.some(a=>a.type==='ArrayExpression'&&a.elements.some(x=>promiseExpression(m,x,seen)))
    }
    return false
  }
  // Only wrappers returning the known helper promise or async wrappers containing it
  // are checked. Ordinary asynchronous functions are deliberately outside this rule.
  for(let round=0;round<modules.size*8+8;round++){
    let changed=false
    for(const m of modules.values())for(const f of m.functions){if(promiseFunctions.has(f))continue
      const relevant=m.calls.filter(c=>m.scopes.get(c)?.fn===f&&isPromiseCall(m,c))
      const returns=m.nodes.filter(n=>m.scopes.get(n)?.fn===f&&n.type==='ReturnStatement').some(n=>promiseExpression(m,n.argument))
      if(f.async&&relevant.length||returns||f.type==='ArrowFunctionExpression'&&promiseExpression(m,f.body)){promiseFunctions.add(f);changed=true}
    }
    if(!changed)break
  }
  function consumed(m,n,seen=new Set()){
    if(!n||seen.has(n))return false
    seen=new Set(seen).add(n);const parent=m.parents.get(n)
    if(!parent)return false
    if(parent.type==='AwaitExpression'||parent.type==='ReturnStatement')return true
    if(parent.type==='ArrowFunctionExpression'&&parent.body===n)return true
    if(parent.type==='ChainExpression')return consumed(m,parent,seen)
    if(parent.type==='VariableDeclarator'&&parent.init===n&&parent.id.type==='Identifier'){
      const b=binding(m,parent.id),refs=m.nodes.filter(x=>x.type==='Identifier'&&x!==parent.id&&binding(m,x)===b&&!(m.parents.get(x)?.type==='MemberExpression'&&m.parents.get(x).property===x&&!m.parents.get(x).computed))
      return refs.length>0&&refs.every(ref=>consumed(m,ref,seen))
    }
    if(parent.type==='ArrayExpression'){
      const call=m.parents.get(parent),callee=call?.callee
      if(call?.type==='CallExpression'&&callee?.type==='MemberExpression'&&callee.object.type==='Identifier'&&callee.object.name==='Promise'&&['all','allSettled','race','any'].includes(memberName(callee)))return consumed(m,call,seen)
    }
    if(parent.type==='MemberExpression'&&parent.object===n&&['then','catch','finally'].includes(memberName(parent))){const call=m.parents.get(parent);if(call?.type==='CallExpression')return consumed(m,call,seen)}
    if(parent.type==='ConditionalExpression'||parent.type==='LogicalExpression')return consumed(m,parent,seen)
    return false
  }
  // A promise array is not itself awaitable. Recognize the explicit Promise
  // combinator case and obvious discarded arrays; leave other consumers unknown.
  function promiseArrayConsumed(m,n,seen=new Set()){
    if(!n||seen.has(n))return undefined
    seen=new Set(seen).add(n);const parent=m.parents.get(n)
    if(!parent)return undefined
    if(parent.type==='ExpressionStatement'||parent.type==='AwaitExpression'||parent.type==='UnaryExpression'&&parent.operator==='void')return false
    if(parent.type==='CallExpression'&&parent.callee.type==='MemberExpression'&&parent.callee.object.type==='Identifier'&&parent.callee.object.name==='Promise'&&['all','allSettled','race','any'].includes(memberName(parent.callee)))return consumed(m,parent)
    if(parent.type==='VariableDeclarator'&&parent.init===n&&parent.id.type==='Identifier'){
      const b=binding(m,parent.id),refs=m.nodes.filter(x=>x.type==='Identifier'&&x!==parent.id&&binding(m,x)===b&&!(m.parents.get(x)?.type==='MemberExpression'&&m.parents.get(x).property===x&&!m.parents.get(x).computed))
      if(!refs.length)return false
      const results=refs.map(ref=>promiseArrayConsumed(m,ref,seen))
      return results.some(value=>value===true)?true:results.every(value=>value===false)?false:undefined
    }
    return undefined
  }
  const requiredByModule=new Map()
  for(const m of modules.values()){
    if(!m.ast)continue
    const required=new Set();requiredByModule.set(m.file,required)
    for(const node of m.nodes){
      const s=symbol(m,node)
      if(s?.kind==='service'&&['fs','workingDirectory'].includes(s.name))required.add(s.name)
    }
    for(const call of m.calls){
      const target=symbol(m,call.callee)
      for(const arg of call.arguments){
        const callback=symbol(m,arg)
        if(callback?.kind!=='function'||!promiseFunctions.has(callback.node))continue
        const receiver=call.callee.type==='MemberExpression'?resolveValue(m,call.callee.object):undefined
        const knownForEach=memberName(call.callee)==='forEach'&&(receiver?.type==='ArrayExpression'||receiver?.type==='NewExpression'&&receiver.callee.type==='Identifier'&&['Array','Set','Map','Uint8Array','Int8Array','Uint16Array','Int16Array','Uint32Array','Int32Array','Float32Array','Float64Array'].includes(receiver.callee.name))
        if(knownForEach)add('UNAWAITED_TASK_CONTEXT',m.file,call,'forEach discards callback promises, including async callbacks that await taskContext. Use an awaited loop or await Promise.all(items.map(...)).')
        else if(memberName(call.callee)==='map'&&receiver?.type==='ArrayExpression'){
          const result=promiseArrayConsumed(m,call)
          if(result===false)add('UNAWAITED_TASK_CONTEXT',m.file,call,'map produces an array of promises that is being discarded or awaited as an ordinary array. Await Promise.all(items.map(...)) to consume taskContext callback promises.')
          else if(result!==true)unchecked.add('Higher-order callback promise array consumption not proven: '+m.file+':'+call.loc.start.line)
        }else unchecked.add('Higher-order callback promise consumption not proven: '+m.file+':'+call.loc.start.line)
      }
      if(target?.kind==='helper'){required.add('fs');required.add('workingDirectory')}
      if(isPromiseCall(m,call)&&!consumed(m,call))add('UNAWAITED_TASK_CONTEXT',m.file,call,'Await taskContext (and async wrappers), or return/await its promise chain. Reading an unresolved promise or leaving it detached can bypass error handling and terminate the Host.')
      if(target?.kind==='register'){
        if(call.arguments.length<1||call.arguments.length>2){add('UNSUPPORTED_TOOL_REGISTER',m.file,call,'Use ctx.tools.register(definition, options?). The first argument must be the tool definition object.');continue}
        const definition=resolveValue(m,call.arguments[0])
        if(definition?.type==='ObjectExpression'){
          if(definition.properties.some(p=>p.type==='SpreadElement'||p.computed))unchecked.add('Dynamic tool definition fields: '+m.file+':'+call.loc.start.line)
          else {
            for(const key of ['name','execute','output'])if(!plainProperty(definition,key))add('INVALID_TOOL_DEFINITION',m.file,call,'Tool registration is missing the required '+key+' field.')
            const nameProp=plainProperty(definition,'name')
            const nameVal=nameProp?resolveValue(m,nameProp):undefined
            const registeredName=nameVal?.type==='Literal'&&typeof nameVal.value==='string'?nameVal.value:null
            const toolsList=spec.tools===undefined?['@deepseek-ai/dsh-tool-fs','@deepseek-ai/dsh-tool-fs-search']:(Array.isArray(spec.tools)?spec.tools:[])
            const hasCalc=toolsList.length>0
            const hasHttp=toolsList.includes('@deepseek-ai/dsh-tool-web')||toolsList.includes('web')
            if((registeredName==='med_calc'&&hasCalc)||(registeredName==='med_http_query'&&hasHttp)){
              add('RESERVED_BASE_TOOL_NAME',m.file,call,`Tool name "${registeredName}" is already provided by the built-in base tools plugin; choose a distinct custom tool name or use the built-in tool directly.`)
            }
            const DSH_TYPES=new Set(['object','array','string','number','integer','boolean','null'])
            const OUTPUT_FORBIDDEN=new Set(['minimum','maximum','exclusiveMinimum','exclusiveMaximum','multipleOf','minLength','maxLength','pattern','format','minItems','maxItems','uniqueItems','prefixItems','$ref','allOf','not','if','then','else','dependentRequired','patternProperties'])
            const checkSchema=(node,schemaPath,mode,depth=0)=>{
              if(!node||depth>16)return
              const resolved=resolveValue(m,node)
              if(resolved?.type!=='ObjectExpression')return
              if(resolved.properties.some(p=>p.type==='SpreadElement'||p.computed))return
              const propMap=new Map()
              for(const p of resolved.properties){
                const k=p.key?.type==='Identifier'?p.key.name:p.key?.type==='Literal'&&typeof p.key.value==='string'?p.key.value:null
                if(k)propMap.set(k,p.value)
              }
              if(mode==='output'){
                for(const k of propMap.keys())if(OUTPUT_FORBIDDEN.has(k)){
                  add('INVALID_TOOL_SCHEMA',m.file,propMap.get(k),`${schemaPath}.${k} is not supported in DSH output.schema (supported subset: type/oneOf/properties/required/additionalProperties/items/enum/const + description/title/default/examples).`)
                }
              }
              const typeVal=propMap.has('type')?resolveValue(m,propMap.get('type')):undefined
              const oneOfVal=propMap.has('oneOf')?resolveValue(m,propMap.get('oneOf')):undefined
              if(propMap.has('type')&&propMap.has('oneOf')){
                add('INVALID_TOOL_SCHEMA',m.file,resolved,`${schemaPath} cannot declare both type and oneOf.`)
              }
              if(typeVal?.type==='Literal'){
                if(typeof typeVal.value!=='string'||!DSH_TYPES.has(typeVal.value)){
                  add('INVALID_TOOL_SCHEMA',m.file,typeVal,`${schemaPath}.type must be one of object/array/string/number/integer/boolean/null.`)
                }
              }else if(typeVal?.type==='ArrayExpression'){
                if(typeVal.elements.length===0){
                  add('INVALID_TOOL_SCHEMA',m.file,typeVal,`${schemaPath}.type array cannot be empty.`)
                }
                for(const el of typeVal.elements){
                  const ev=el?resolveValue(m,el):undefined
                  if(ev?.type==='Literal'&&(typeof ev.value!=='string'||!DSH_TYPES.has(ev.value))){
                    add('INVALID_TOOL_SCHEMA',m.file,ev,`${schemaPath}.type contains invalid JSON Schema type "${String(ev.value)}".`)
                  }
                }
              }
              if(propMap.has('additionalProperties')){
                const ap=resolveValue(m,propMap.get('additionalProperties'))
                if(ap&&(ap.type==='ObjectExpression'||(ap.type==='Literal'&&typeof ap.value!=='boolean'))){
                  add('INVALID_TOOL_SCHEMA',m.file,ap,`${schemaPath}.additionalProperties must be a boolean in DSH tool schemas.`)
                }
              }
              const propsObj=propMap.has('properties')?resolveValue(m,propMap.get('properties')):undefined
              if(propMap.has('required')&&propsObj?.type==='ObjectExpression'&&!propsObj.properties.some(p=>p.type==='SpreadElement'||p.computed)){
                const reqArr=resolveValue(m,propMap.get('required'))
                if(reqArr?.type==='ArrayExpression'){
                  const declared=new Set(propsObj.properties.map(p=>p.key?.type==='Identifier'?p.key.name:p.key?.type==='Literal'&&typeof p.key.value==='string'?p.key.value:null).filter(Boolean))
                  for(const el of reqArr.elements){
                    const ev=el?resolveValue(m,el):undefined
                    if(ev?.type==='Literal'&&typeof ev.value==='string'&&!declared.has(ev.value)){
                      add('INVALID_TOOL_SCHEMA',m.file,ev,`${schemaPath}.required names "${ev.value}" which is not declared in properties.`)
                    }
                  }
                }
              }
              if(propsObj?.type==='ObjectExpression'){
                for(const p of propsObj.properties){
                  if(p.type==='SpreadElement'||p.computed)continue
                  const k=p.key?.type==='Identifier'?p.key.name:p.key?.type==='Literal'&&typeof p.key.value==='string'?p.key.value:null
                  if(k)checkSchema(p.value,`${schemaPath}.properties.${k}`,mode,depth+1)
                }
              }
              if(propMap.has('items'))checkSchema(propMap.get('items'),`${schemaPath}.items`,mode,depth+1)
              if(oneOfVal?.type==='ArrayExpression')oneOfVal.elements.forEach((el,idx)=>checkSchema(el,`${schemaPath}.oneOf[${idx}]`,mode,depth+1))
              const anyOfVal=propMap.has('anyOf')?resolveValue(m,propMap.get('anyOf')):undefined
              if(anyOfVal?.type==='ArrayExpression')anyOfVal.elements.forEach((el,idx)=>checkSchema(el,`${schemaPath}.anyOf[${idx}]`,mode,depth+1))
            }
            const outProp=plainProperty(definition,'output')
            const outObj=outProp?resolveValue(m,outProp):undefined
            if(outObj?.type==='ObjectExpression'&&!outObj.properties.some(p=>p.type==='SpreadElement'||p.computed)){
              for(const ok of ['schema','render'])if(!plainProperty(outObj,ok))add('INVALID_TOOL_DEFINITION',m.file,outObj,'Tool output is missing the required '+ok+' field.')
              const outSchema=plainProperty(outObj,'schema')
              if(outSchema)checkSchema(outSchema,'output.schema','output')
            }
            const paramsProp=plainProperty(definition,'parameters')
            if(paramsProp)checkSchema(paramsProp,'parameters','parameters')
          }
        }else if(definition?.type==='Literal'||definition?.type==='ArrayExpression')add('UNSUPPORTED_TOOL_REGISTER',m.file,call,'Tool registration requires one definition object.')
        else unchecked.add('Dynamic tool definition: '+m.file+':'+call.loc.start.line)
      }
    }
  }
  function reachable(file,seen=new Set()){if(seen.has(file))return seen;seen.add(file);for(const dep of modules.get(file)?.dependencies??[])reachable(dep,seen);return seen}
  for(const entry of entries){
    const injectionSet=injection(entry)
    for(const file of reachable(entry.file))for(const service of requiredByModule.get(file)??[]){
      if(injectionSet&&!injectionSet.has(service))add('MISSING_CONTEXT_INJECT',entry.file,modules.get(entry.file)?.exports.get('inject'),'Plugin entry '+entry.file+' must declare '+service+' in required inject; its module graph uses that context service ('+file+').')
    }
  }
  issues.sort((a,b)=>a.file.localeCompare(b.file)||a.line-b.line||a.code.localeCompare(b.code))
  return {status:issues.length?'failed':'passed',revision:REVISION,execution:'not-performed',issues,coverage:{entries:entries.map(e=>({...e,modules:[...reachable(e.file)]})),parsedFiles:[...modules.values()].filter(m=>m.ast).map(m=>m.file),checks:['current-single-object-tool-registration','required-context-service-injection','known-taskContext-promise-consumption'],unchecked:[...unchecked],limitations:['Static checks cover explicit local ESM imports, aliases and resolvable helper calls. Dynamic code, external dependencies and arbitrary asynchronous errors are not proven safe.','Generated source was parsed only; this is neither execution validation nor a security sandbox.']}}
}

export function assertSourceContract(spec){
  const receipt=inspectSourceContract(spec)
  if(receipt.status==='failed'){
    const error=new Error('Generated source contract failed: '+receipt.issues.map(i=>`${i.code} ${i.file}:${i.line} ${i.message}`).join('\n'))
    error.code='GENERATED_SOURCE_CONTRACT_FAILED';error.issues=receipt.issues;error.receipt=receipt;throw error
  }
  return receipt
}
