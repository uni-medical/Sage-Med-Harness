// LOCKED: false
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import test from 'node:test'
import Ajv2020 from 'ajv/dist/2020.js'
import {entryAddQueryCommand} from '../commands/create/entry-add-draft.js'
import {parsePaperInput} from '../commands/create/entry-add-paper.js'
import {captureWebOrRepoSource} from '../commands/create/paper2plugin/literature.js'
import {pythonPaths, inspectPythonFiles} from '../commands/create/paper2plugin/python-entries.js'
import {selectRepoCommand} from '../commands/create/paper2plugin/repo-manifests.js'
import {routeSources} from '../commands/create/paper2plugin/route-sources.js'
import {assertPaperGraph} from '../core/graph/paper-graph-schema.js'
import {snapshotDigest} from '../core/shared/snapshot-digest.js'

const sha='a'.repeat(40)
const root='https://github.com/sample/Example'
const blob=root+'/blob/'+sha+'/src/math_helpers.py'
const read=p=>JSON.parse(readFileSync(p,'utf8'))
const tree=[{mode:'100644',type:'blob',path:'src/math_helpers.py'}]
const py='def add(x: int, y: int = 2) -> int:\n    print("progress")\n    return x+y\n'
function remote(code, metadata='') {
  return async url=>{
    assert.ok(url.includes(sha))
    const raw=url.endsWith('/src/math_helpers.py')?code:
      url.endsWith('pyproject.toml')?metadata:
      url.endsWith('?recursive=1')?JSON.stringify({tree,sha,truncated:false}):''
    return {bytes:Buffer.from(raw),status:raw?200:404}
  }
}
function workspace(t) {
  const dir=mkdtempSync(join(tmpdir(),'paper-python-'))
  const env={DSH_MED_USER_INVENTORY:join(dir,'inventory'),DSH_MED_FORMAL_INVENTORY:join(dir,'formal'),DSH_HOME:join(dir,'dsh')}
  const before=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]))
  Object.assign(process.env,env)
  t.after(()=>{
    for(const [k,v] of Object.entries(before)) if(v===undefined)delete process.env[k];else process.env[k]=v
    rmSync(dir,{force:true,recursive:true})
  })
  return dir
}
function cli(args,expected=0) {
  const r=spawnSync(process.execPath,[resolve('dist/bin/sagemed-cli.js'),...args],
    {encoding:'utf8',timeout:100000,maxBuffer:16*1024*1024})
  assert.equal(r.status,expected,r.error?.message ?? r.stderr.slice(-1200))
  return JSON.parse(r.stdout)
}
function validGraph(graph) {
  const ajv=new Ajv2020({strict:false,validateFormats:false})
  const schema=name=>read('docs/schemas/'+name+'.schema.json')
  for (const name of ['entry-index','capability-registry','interface-contracts']) ajv.addSchema(schema(name))
  const check=ajv.compile(schema('paper-graph'))
  assert.ok(check(graph),JSON.stringify(check.errors))
  const {digest,...body}=graph
  assert.equal(snapshotDigest(body),digest)
  assert.equal(check({...graph,readyForReview:true,reviewGaps:['incomplete-delivery']}),false)
}
async function build(code,exit=0) {
  const data=typeof code==='string'?await captureWebOrRepoSource(blob,remote(code)):code
  const input=parsePaperInput({materials:[data],targetType:'cli'})
  const view=await entryAddQueryCommand(['add'],new Map([['--paper-input',JSON.stringify(input)]]),false)
  const result=cli(['create','build','--draft',view.draft.draftId,'--accept',view.review.digest],exit)
  assert.ok(result.graph,result.graphError)
  validGraph(result.graph)
  return result
}

test('pinned discovery uses AST only, rejects path escapes and does not guess between functions',async t=>{
  const file=join(workspace(t),'unexpected')
  const code='open('+JSON.stringify(file)+',"w").close()\n'+py+'def double(x): return x*2\n'
  const data=await captureWebOrRepoSource(root+'/tree/'+sha,remote(code))
  const input=parsePaperInput({materials:[data],targetType:'auto'})
  const commands=routeSources(input).bins.map(b=>b.command)
  assert.equal(existsSync(file),false)
  assert.equal(commands.length,2)
  assert.equal(selectRepoCommand(commands,'run tools'),undefined)
  assert.equal(selectRepoCommand(commands,'double').python.name,'double')
  assert.deepEqual(pythonPaths({tree:[...tree,...['../other.py','tests/test_x.py','setup.py'].map(path=>({...tree[0],path})),
    {...tree[0],mode:'120000',path:'link.py'}]},''),['src/math_helpers.py'])
  await assert.rejects(inspectPythonFiles({'../bad.py':py}))
  await assert.rejects(captureWebOrRepoSource(root+'/blob/main/src/math_helpers.py',remote(py)))
  const bad=structuredClone(input)
  bad.materials[0].repoProbe.pythonEntries[0].parameters[0].required=123
  assert.throws(()=>parsePaperInput(bad),/invalid frozen Python entry/)
  const duplicate=structuredClone(input)
  const entries=duplicate.materials[0].repoProbe.pythonEntries
  entries.push(entries[0])
  assert.throws(()=>parsePaperInput(duplicate),/duplicate Python/)
  const metadata='[project.scripts]\nother = "pkg:main"\n'
  const explicit=await captureWebOrRepoSource(blob,remote(py,metadata))
  assert.equal(routeSources({materials:[explicit]}).bins[0].command.python.name,'add')
  const [script]=await inspectPythonFiles({'tool.py':'import argparse\nif __name__ == "__main__":\n    argparse.ArgumentParser().parse_args()\n'})
  assert.equal(script.name,null)
})

test('a reviewed function is installed by the CLI pipeline and exposes a source-backed graph and JSON command',async t=>{
  const dir=workspace(t)
  const result=await build(('print("loaded")\n'+py).replaceAll('\n','\r\n'))
  const graph=result.graph
  assert.equal(result.endpoint.code,'E04')
  assert.equal(graph.readyForReview,true)
  assert.equal(graph.nodes[0].installationStatus,'formal')
  assert.equal(graph.nodes[0].runStatus,'formal')
  assert.equal(graph.interfaces.snapshots[0].revision,sha)
  const contract=graph.interfaces.interfaces[0]
  assert.deepEqual(contract.inputs.map(f=>[f.path,f.type,f.required]),[['/x','integer',true],['/y','integer',false]])
  assert.equal(contract.outputs[0].fields[0].path,'/result')
  assert.equal(graph.nodes[0].interface.contractDigest,contract.contractDigest)
  const review=cli(['create','review','--draft',graph.draftId,'--graph'])
  assert.equal(review.graph.digest,graph.digest)
  const row=read(join(dir,'inventory/index.json')).entries[0]
  assert.equal(row.installationCheck.reportSha256,graph.nodes[0].reportSha256)
  const details=read(join(dir,'inventory',row.installationCheck.report)).outcome.plan.details
  const entryPath='src/math_helpers.py'
  assert.equal(graph.nodes[0].pythonProject.entry,entryPath)
  assert.deepEqual(details.sourceEvidence,{[entryPath]:graph.interfaces.snapshots[0].sha256})
  assert.equal(details.providerKind,'generated-python')
  assert.equal(details.bin,graph.nodes[0].interface.command)
  const inspected=cli(['inspect',row.id,'--section','interfaces','--json'])
  assert.equal(inspected.items[0].value.contractDigest,contract.contractDigest)
  assert.equal(inspected.runtimeVerified,false)
  const verified=cli(['install','verify',row.id,'--json'])
  assert.equal(verified.checks[0].check.status,'passed')
  assert.equal(verified.checks[0].check.source,row.installationCheck.source)
  const installed=cli(['install',row.id,'--no-user-path','--allow-unreviewed','--json'])
  assert.equal(installed.plan.details.bin,details.bin)
  if(process.platform==='win32')return
  const call=(value,input)=>spawnSync(details.shimPath,['--json',value],{encoding:'utf8',timeout:10000,input})
  assert.deepEqual(JSON.parse(call('{"x":4}').stdout),{result:6})
  assert.deepEqual(JSON.parse(call('-','{"x":1,"y":3}').stdout),{result:4})
  for(const arg of ['{"x":4,"x":3}','{}','[]','{"x":1,"extra":true}'])assert.notEqual(call(arg).status,0)
  writeFileSync(join(details.providerPath,'source.py'),'def add(x,y=2): return 0')
  assert.match(call('{"x":4}').stderr,/reviewed Python source changed/)
})

test('an unavailable module keeps the component candidate with a graph gap',async t=>{
  workspace(t)
  const {graph}=await build('import missing_module_for_paper_test\n'+py,2)
  assert.equal(graph.nodes[0].installationStatus,'candidate')
  assert.equal(graph.nodes[0].runStatus,'candidate')
  assert.equal(graph.readyForReview,false)
  assert.ok(graph.reviewGaps.some(g=>g.startsWith('admission:')))
})

test('an argparse script keeps its original argv and does not claim an inferred argument schema',async t=>{
  const dir=workspace(t)
  const code=[
    'import argparse',
    'if __name__ == "__main__":',
    '    parser=argparse.ArgumentParser()',
    '    parser.add_argument("--value",type=int,required=True)',
    '    print(parser.parse_args().value * 2)',
  ].join('\n')
  const {graph}=await build(code)
  assert.equal(graph.readyForReview,true)
  assert.equal(graph.nodes[0].interface.coverage,'missing')
  assert.equal(graph.interfaces.interfaces[0].inputs.length,0)
  const row=read(join(dir,'inventory/index.json')).entries[0]
  const details=read(join(dir,'inventory',row.installationCheck.report)).outcome.plan.details
  if(process.platform==='win32')return
  const result=spawnSync(details.shimPath,['--value','7'],{encoding:'utf8',timeout:10000})
  assert.equal(result.status,0,result.stderr)
  assert.equal(result.stdout.trim(),'14')
})

const entry='src/numbers_demo/tools/sums.py'
const modules={
  'src/numbers_demo/__init__.py':'',
  'src/numbers_demo/tools/__init__.py':'',
  [entry]:'from .ops import combine\n\ndef add(x:int,y:int=2)->int:\n    return combine(x,y)\n',
  'src/numbers_demo/tools/ops.py':'from numbers_demo.common import numeric\n\ndef combine(x,y): return numeric(x)+numeric(y)\n',
  'src/numbers_demo/common.py':'def numeric(x): return int(x)\n',
  'src/numbers_demo/unused.py':'raise RuntimeError("unrelated source")\n',
}
async function project(files,options={}) {
  const listing={sha,truncated:false,tree:Object.keys(files).map(path=>({path,type:'blob',mode:options.link===path?'120000':'100644'}))}
  const url=root+'/blob/'+sha+'/'+entry
  return captureWebOrRepoSource(url,async url=>{
    assert.ok(url.includes(sha))
    const path=url.split('/'+sha+'/').at(-1)
    const text=url.endsWith('?recursive=1') ? JSON.stringify(listing) : files[path]
    if (path==='src/numbers_demo/unused.py' || path===options.link) throw Error('unexpected module download')
    return {status:text===undefined?404:200,bytes:Buffer.from(text??'')}
  })
}

test('multi-file Python imports are pinned per entry and run through create, verify and install',async t=>{
  const w=workspace(t)
  const data=await project(modules)
  const input={materials:[data],targetType:'auto'}
  const {bins}=routeSources(parsePaperInput(input))
  assert.equal(bins.length,1)
  assert.equal(bins[0].command.python.name,'add')
  const bad=structuredClone(input)
  bad.materials[0].repoProbe.pythonProjects.sources['src/numbers_demo/common.py']=''
  assert.throws(()=>parsePaperInput(bad),/module digest/)
  const {graph}=await build(data)
  assert.equal(graph.readyForReview,true)
  const snapshot=graph.nodes[0].pythonProject
  assert.deepEqual([snapshot.root,snapshot.entry,snapshot.missing],['src',entry,[]])
  assert.deepEqual(snapshot.files.map(f=>f.path),Object.keys(modules).filter(p=>!p.endsWith('unused.py')).sort())
  assertPaperGraph(graph)
  const invalid=structuredClone(graph)
  invalid.nodes[0].pythonProject.files[0].path='../escape.py'
  assert.throws(()=>assertPaperGraph(invalid),/invalid paper graph/)
  const id=graph.nodes[0].entryId
  const checked=cli(['install','verify',id,'--json'])
  assert.equal(checked.checks[0].check.status,'passed')
  const installed=cli(['install',id,'--no-user-path','--allow-unreviewed','--json'])
  const details=installed.plan.details
  assert.deepEqual(details.sourceEvidence,Object.fromEntries(snapshot.files.map(f=>[f.path,f.sha256])))
  assert.ok(details.providerPath.startsWith(w))
  if (process.platform==='win32') return
  const invoke=()=>spawnSync(details.shimPath,['--json','{"x":7}'],{encoding:'utf8',timeout:10000})
  const first=invoke()
  assert.equal(first.status,0,first.stderr)
  assert.deepEqual(JSON.parse(first.stdout),{result:9})
  writeFileSync(join(details.providerPath,'modules/src/numbers_demo/common.py'),'def numeric(x): return 0')
  assert.match(invoke().stderr,/reviewed Python module changed/)
})

test('a linked or unavailable local module never passes as a self-contained Python CLI',async t=>{
  workspace(t)
  const link='src/numbers_demo/tools/ops.py'
  const data=await project(modules,{link})
  const {graph}=await build(data,2)
  assert.equal(graph.readyForReview,false)
  assert.deepEqual(graph.nodes[0].pythonProject.missing,[link])
  assert.equal(graph.nodes[0].installationStatus,'candidate')
  assert.ok(graph.reviewGaps.includes('missing-python-source:'+graph.nodes[0].entryId))
})

test('one pinned tree isolates import cycles, source gaps and unrelated commands',async()=>{
  const files={
    'src/demo/__init__.py':'',
    'src/demo/alpha.py':'from . import beta\ndef first(): return beta.value\n',
    'src/demo/beta.py':'from . import alpha\nvalue=1\n',
    'src/demo/broken.py':'from .unavailable import f\ndef other(): return f()\n',
  }
  const paths=Object.keys(files)
  async function scan(names) {
    const listing={sha,truncated:false,tree:names.map(path=>({path,type:'blob',mode:'100644'}))}
    const data=await captureWebOrRepoSource(root+'/tree/'+sha,async url=>{
      const path=url.split('/'+sha+'/').at(-1)
      const text=url.endsWith('?recursive=1') ? JSON.stringify(listing) : files[path]
      return {status:text===undefined?404:200,bytes:Buffer.from(text??'')}
    })
    return parsePaperInput({targetType:'auto',materials:[data]})
  }
  const input=await scan(paths)
  const {projects}=input.materials[0].repoProbe.pythonProjects
  assert.deepEqual(projects['src/demo/alpha.py'].files.map(f=>f.path),paths.slice(0,3))
  assert.deepEqual(projects['src/demo/alpha.py'].missing,[])
  assert.deepEqual(projects['src/demo/broken.py'].missing,['src/demo/unavailable.py'])
  const commands=routeSources(input).bins.map(b=>b.command)
  assert.equal(commands[0].pythonProject.fileCount,3)
  assert.deepEqual(commands[1].pythonProject.missing,['src/demo/unavailable.py'])
  assert.deepEqual(routeSources(await scan([...paths].reverse())).bins.map(b=>b.command),commands)
  const unsafe=structuredClone(input)
  unsafe.materials[0].repoProbe.pythonProjects.projects['src/demo/alpha.py'].files[0].path='../escape.py'
  assert.throws(()=>parsePaperInput(unsafe),/unsafe or duplicate Python module/)
})
