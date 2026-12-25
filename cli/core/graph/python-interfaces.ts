// LOCKED: false
import assert from 'node:assert/strict'
import type {UserEntry} from '../catalog/user-inventory.js'
import type {CapabilityRegistry} from './capability-registry.js'
import {interfaceDigest, interfaceTextDigest, parseInterfaceContractStore,
  type InterfaceContract, type InterfaceField, type InterfaceSnapshot, type InterfaceContractStore} from './interface-contracts.js'
import {pythonArtifact} from '../../commands/create/generated-python-install.js'
import {inspectPythonFiles, pythonInputAnnotation, pythonInputs} from '../../commands/create/paper2plugin/python-entries.js'
import {returnsRecords} from '../../commands/create/paper2plugin/python-json-types.js'

export function pythonFieldTypes(annotation:string) {
  const scalar:Record<string,InterfaceField['type']>={str:'string',int:'integer',float:'number',bool:'boolean',dict:'object',list:'array'}
  const value=annotation.replace(/\s/g,'').replace(/^typing\./,'')
  const nullable=/^Optional\[/.test(value) || /\|None$/.test(value)
  const type=value.replace(/^Optional\[(.*)\]$/,'$1').replace(/\|None$/,'')
  const array=/^(?:list|List)\[(.*)\]$/.exec(type)
  const plain=(name:string)=>Object.hasOwn(scalar,name) ? scalar[name]! : 'unknown'
  return {type:array ? 'array' as const : /^(?:dict|Dict)\[/.test(type) ? 'object' as const : plain(type),
    itemType:array ? plain(array[1]!) : null,nullable:nullable ? true : null}
}

// Recheck the AST against the pinned bytes. Never execute source to infer a field.
export async function pythonInterfaceStore(registry:CapabilityRegistry, rows:UserEntry[], previous?:InterfaceContractStore) {
  const implementations=new Map(registry.implementations.map(i=>[i.id,i]))
  const snapshots=new Map(previous?.snapshots.map(s=>[s.id,s]))
  const interfaces:InterfaceContract[]=[...previous?.interfaces ?? []]
  for (const row of rows) {
    if (row.entry.type!=='cli' || !row.stableId.startsWith('paper-python:')) continue
    const impl=implementations.get(row.id)
    if (!impl) continue
    assert(impl.userEntry?.version===row.version,'Python interface version changed')
    const {spec,source:content}=pythonArtifact(row)
    const {repository,revision,directory,python}=spec
    const source=repository+'/blob/'+revision+'/'+(directory ? directory+'/' : '')+python.path
    const sha256=interfaceTextDigest(content)
    assert(sha256===python.sha256 && python.signature && content.includes(python.signature),'invalid Python source evidence')
    const found=await inspectPythonFiles({[python.path]:content},'declarations',undefined,[python])
    assert(found.some(e=>interfaceDigest(e)===interfaceDigest(python)),'Python interface does not match its source')
    const id='iface-src:'+interfaceDigest([source,sha256]).slice(0,40)
    const snapshot:InterfaceSnapshot={id,source,repository,revision,sha256,content}
    snapshots.set(id,snapshot)
    const evidence=[{snapshotId:id,quote:python.signature}]
    const inputs=pythonInputs(python).map(({path,annotation,required,signature})=>({path:'/'+path,
      ...pythonFieldTypes(pythonInputAnnotation(path,annotation,spec.argumentAdapters)),required,
      evidence:[{snapshotId:id,quote:signature}]}))
    const outputs=python.name ? [{id:'result',kind:'non-error' as const,evidence,fields:[
      {path:'/result',...pythonFieldTypes(python.resultModel?'dict':returnsRecords(python)?'list[dict]':python.returns),required:true,evidence},
      ...python.resultModel?.fields.map(({name,annotation,quote})=>({path:'/result/'+name,
        ...pythonFieldTypes(annotation),required:true,evidence:[{snapshotId:id,quote}]}))??[]]}] : []
    const body:Omit<InterfaceContract,'contractDigest'>={entryId:row.id,source:{repository,revision},
      channel:'cli-argv',extraction:'python-ast',inputCoverage:python.name?'partial':'missing',
      parameterCoverage:python.name?'complete':'partial',inputs,outputs,
      gaps:[python.name?'Named arguments use --json. Annotations do not verify runtime types or output values.':'Script argument contract not inferred from --help.']}
    interfaces.push({...body,contractDigest:interfaceDigest(body)})
  }
  return parseInterfaceContractStore({schemaVersion:1,artifact:'dsh-med-interface-contracts',registryDigest:interfaceDigest(registry),
    interfaces,snapshots:[...snapshots.values()]},registry)
}
