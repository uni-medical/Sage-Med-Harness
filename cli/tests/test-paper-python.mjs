// LOCKED: false
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import test from 'node:test'
import {scriptedDsh} from './fixtures/paper-dsh.mjs'
import Ajv2020 from 'ajv/dist/2020.js'
import {entryAddQueryCommand} from '../commands/create/entry-add-draft.js'
import {parsePaperInput} from '../commands/create/entry-add-paper.js'
import {captureWebOrRepoSource} from '../commands/create/paper2plugin/literature.js'
import {pythonPaths, inspectPythonFiles, pythonExecutable} from '../commands/create/paper2plugin/python-entries.js'
import {selectRepoCommand} from '../commands/create/paper2plugin/repo-manifests.js'
import {routeSources} from '../commands/create/paper2plugin/route-sources.js'
import {assertPaperGraph,assertPaperInstall} from '../core/graph/paper-graph-schema.js'
import {snapshotDigest} from '../core/shared/snapshot-digest.js'

const sha='a'.repeat(40)
const root='https://github.com/sample/Example'
const blob=root+'/blob/'+sha+'/src/math_helpers.py'
const read=p=>JSON.parse(readFileSync(p,'utf8'))
const tree=[{mode:'100644',type:'blob',path:'src/math_helpers.py'}]
const py='def add(x: int, y: int = 2) -> int:\n    print("progress")\n    return x+y\n'
test('Python adapter evidence uses its measured host only when no private wheel environment exists',async()=>{
  const {captureInstallationEnvironment}=await import('../core/installer/engine/installation-evidence.js')
  const details={providerKind:'generated-python',providerPath:tmpdir(),pythonRuntime:'3.12.4-linux-x86_64'}
  const plan={type:'cli',resolvedSource:'user-cli:local',details}
  const evidence=[]
  const options={run:async()=>{throw Error('attempted separate environment probe')}}
  const env=await captureInstallationEnvironment(plan,options,'passed',evidence)
  assert.deepEqual(env,{platform:process.platform+'-'+process.arch,python:'3.12.4'})
  assert.deepEqual(evidence,[])
  assert.equal((await captureInstallationEnvironment(plan,options,'failed')).python,undefined)
  for(const bad of [undefined,'3.12-linux','3.12.3-linux-unreviewed/path']){
    await assert.rejects(captureInstallationEnvironment({...plan,details:{...details,pythonRuntime:bad}},
      options,'passed'),/measured Python/)
  }
  for(const change of [{providerKind:'pypi'},{pythonWheelLockSha256:'a'.repeat(64)}]){
    await assert.rejects(captureInstallationEnvironment({...plan,details:{...details,...change}},
      options,'passed'),/attempted separate environment probe/)
  }
})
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
test('reviewed extension stays bound to a local wheel, immutable source and build lock',async t=>{
  const {intakeHash:hash}=await import('../core/shared/fs-lock.ts')
  const {readWheelSources,recordedWheel,fetchRecordedWheel,extensionSpec}=await import('../commands/create/python-wheel-sources.ts')
  const {fetchLockedWheel}=await import('../commands/create/python-wheel-recovery.ts')
  const {prepareExtension}=await import('../../docs/examples/metaharness/paper-build-extension.mjs')
  const {bundleExtensions,bindExtensions,requirementsText,writePaperResources,verifiedPaperSnapshot,reviewedWheelIndex}=
    await import('../../docs/examples/metaharness/paper-resources.mjs')
  const {symlinkSync,unlinkSync}=await import('node:fs')
  const dir=workspace(t),registry=join(dir,'wheel-sources.json')
  const build={repository:root,revision:sha,module:'local_op',setupSha256:'1'.repeat(64),sourceSha256:'2'.repeat(64),buildLockSha256:'3'.repeat(64)}
  const filename='local_op-0+g'+sha+'-cp312-cp312-linux_x86_64.whl'
  const file=join(dir,'wheels',filename)
  mkdirSync(join(dir,'wheels'))
  const zip=spawnSync(pythonExecutable(),['-I','-S','-c',[
    'import zipfile, sys',
    'with zipfile.ZipFile(sys.argv[1], "w") as z:',
    '    z.writestr("local_op.cpython-312-x86_64-linux-gnu.so", b"fixture bytes")',
    '    z.writestr("local_op-0+g'+sha+'.dist-info/METADATA", "Metadata-Version: 2.1\\nName: local-op\\nVersion: 0+g'+sha+'\\n")'
  ].join('\n'),file],{encoding:'utf8'})
  assert.equal(zip.status,0,zip.stderr)
  const bytes=readFileSync(file),sha256=hash(bytes)
  const wheel={name:filename,sha256}
  const original={filename,sha256,build,imports:[build.module],bytes:bytes.length}
  const load=(row)=>{
    writeFileSync(registry,JSON.stringify({schemaVersion:1,wheels:[row]}))
    return readWheelSources(registry)
  }
  const records=await load(original),source=recordedWheel(records,wheel)
  const schema=new Ajv2020({strictSchema:false}).compile(JSON.parse(readFileSync('docs/schemas/paper-wheel-sources.schema.json')))
  const valid=row=>schema({schemaVersion:1,wheels:[row]})
  assert.equal(valid(source),true,JSON.stringify(schema.errors))
  assert.deepEqual(recordedWheel(await load(source),wheel),source)
  const reuse={kind:'github-python',revisionUrl:root+'/tree/'+sha}
  bindExtensions([source],reuse)
  for(const bad of [{...reuse,kind:'generated'},{...reuse,revisionUrl:root+'/tree/main'},undefined])
    assert.throws(()=>bindExtensions([source],bad),/reviewed CLI revision/)
  assert.equal(requirementsText([source]),'./wheels/'+filename+' --hash=sha256:'+sha256+'\n')
  assert.throws(()=>recordedWheel(records,{...wheel,sha256:'4'.repeat(64)}),/changed wheel/)
  let calls=0
  const fetch=async()=>{++calls;throw Error('unexpected network')}
  await assert.rejects(fetchRecordedWheel(wheel,records,dir,fetch),/missing bundled extension/)
  await assert.rejects(fetchLockedWheel(wheel,dir,fetch),/missing bundled extension/)
  assert.equal(calls,0)
  for(const patch of [{url:'file:///irrelevant'}, {indexUrl:'https://pypi.org/simple/'},{assetPath:'x'}, {releaseCommit:sha},
    {build:{...build,buildLockSha256:undefined}},{build:{...build,module:'../name'}},{build:{...build,revision:'main'}},
    {bytes:16*1024**2+1}]) {
    assert.equal(valid({...source,...patch}),false)
    await assert.rejects(load({...source,...patch}))
  }
  for(const patch of [{build:{...build,revision:'b'.repeat(40)}},{imports:['other']},{wheelTag:'py3-none-any'},
    {filename:filename.replace('cp312','cp311')},{filename:filename.replace('local_op','other')},
    {build:undefined,url:'https://files.pythonhosted.org/packages/11/22/'+'0'.repeat(60)+'/'+filename}])
    await assert.rejects(load({...original,...patch}))
  assert.throws(()=>extensionSpec({...build,command:'unused'}))
  await assert.rejects(prepareExtension({source:dir,accept:sha256,out:join(dir,'unused')}),/explicit absolute/)
  await load(source)
  const files=new Map(),rel='install/pinned_deps/wheels/'+filename,out=join(dir,'portable')
  await bundleExtensions(files,'install',registry,[source])
  assert.deepEqual(files.get(rel),bytes)
  const second=join(dir,'other','wheel-sources.json')
  mkdirSync(join(dir,'other'))
  writeFileSync(second,readFileSync(registry))
  const combined=await reviewedWheelIndex([second,registry])
  const bundled=new Map()
  await bundleExtensions(bundled,'install',combined.origins,[source])
  assert.deepEqual(bundled,files)
  await assert.rejects(bundleExtensions(new Map(),'install',(await reviewedWheelIndex(second)).origins,[source]),/missing reviewed/)
  mkdirSync(join(dir,'other','wheels'))
  writeFileSync(join(dir,'other','wheels',filename),Buffer.alloc(bytes.length))
  await assert.rejects(bundleExtensions(new Map(),'install',combined.origins,[source]),/changed/)
  await writePaperResources(out,files)
  await writePaperResources(out,files)
  assert.deepEqual((await verifiedPaperSnapshot(out,'domain_resources')).get(rel),bytes)
  const other=join(out,'install/pinned_deps/wheels/extra')
  writeFileSync(other,'keep')
  await assert.rejects(writePaperResources(out,files),/unexpected file/)
  unlinkSync(other)
  writeFileSync(file,Buffer.alloc(bytes.length))
  await assert.rejects(bundleExtensions(new Map(),'install',registry,[source]),/changed/)
  unlinkSync(file)
  if(process.platform!=='win32'){
    symlinkSync(join(out,rel),file)
    await assert.rejects(bundleExtensions(new Map(),'install',registry,[source]))
  }
  writeFileSync(join(out,rel),'manually edited')
  await assert.rejects(verifiedPaperSnapshot(out,'domain_resources'),/changed staged/)
  await assert.rejects(writePaperResources(out,files),/modified or unrelated/)
})

function cli(args,expected=0) {
  const r=spawnSync(process.execPath,[resolve('dist/bin/sagemed-cli.js'),...args],
    {encoding:'utf8',timeout:100000,maxBuffer:16*1024*1024})
  assert.equal(r.status,expected,r.error?.message ?? r.stderr.slice(-1200))
  return JSON.parse(r.stdout)
}

test('parallel install verify keeps input order, separate homes and exact per-entry receipts after a failing case',async t=>{
  const dir=workspace(t)
  const {pinnedCliReport}=await import('../commands/create/entry-add-paper.ts')
  const {addUserEntries,loadUserInventoryContents}=await import('../core/catalog/user-inventory.ts')
  const code=['first','second','third','fourth'].map(name=>
    'def '+name+'(x: int, y: int = 2) -> int:\n    return x'+(name==='second'?'-':'+')+'y\n').join('\n')
  const input=parsePaperInput({materials:[await captureWebOrRepoSource(blob,remote(code))],targetType:'auto'})
  const {bins}=routeSources(input)
  assert.equal(bins.length,4)
  const entries=bins.map(({command})=>{
    const report=pinnedCliReport({query:'add two integers'},input,input.materials[0].repoProbe,command)
    return {entry:report.receipt.entries[0],materials:report.input}
  })
  const {entryIds}=await addUserEntries({entries},{apply:true,origin:'paper'})
  const bad=entryIds[bins.findIndex(b=>b.command.python.name==='second')]
  const {runEntryChecks}=await import('../commands/install/install-verify-cli.ts')
  const initial=await loadUserInventoryContents()
  const missing='cli:user/added/'+'0'.repeat(24)
  await assert.rejects(runEntryChecks([...entryIds,missing],undefined,{jobs:100}),/unknown user Entry ID/)
  await assert.rejects(runEntryChecks([...entryIds,bad],undefined,{jobs:100}),/distinct Entry IDs/)
  assert.deepEqual(await loadUserInventoryContents(),initial)
  assert.equal(existsSync(join(process.env.DSH_MED_USER_INVENTORY,'checks')),false)
  const cases=join(dir,'cases.json')
  writeFileSync(cases,JSON.stringify({schemaVersion:1,cases:[{input:{x:3},expected:5},{input:{x:-1,y:3},expected:2}]}))
  const ids=entryIds.toReversed()
  const result=cli(['install','verify',ids[0],...ids.slice(1).flatMap(id=>['--id',id]),
    '--jobs','100','--checks',cases,'--json'],2)
  assert.equal(result.concurrency.requested,100)
  assert.ok(result.concurrency.peak>=1 && result.concurrency.peak<=ids.length)
  assert.equal(result.ready,false)
  assert.deepEqual(result.interrupted,[])
  assert.deepEqual(result.checks.map(c=>c.entryId),ids)
  const inventory=await loadUserInventoryContents()
  assert.equal(inventory.entries.length,4)
  const homes=new Set()
  for(const {entryId,check,evidenceRoot} of result.checks){
    const row=inventory.entries.find(r=>r.id===entryId)
    assert.equal(row.entry.trust,entryId===bad?'candidate':'formal')
    assert.equal(check.status,entryId===bad?'failed':'passed')
    assert.deepEqual(row.installationCheck,check)
    const report=read(join(evidenceRoot,check.report))
    assert.equal(report.entryId,entryId)
    assert.equal(report.entryVersion,row.version)
    if(entryId!==bad){
      const home=resolve(process.env.DSH_MED_USER_INVENTORY,check.report,'..','home')
      assert.ok(check.installedPath.startsWith(home))
      homes.add(home)
    }
  }
  assert.equal(homes.size,3)
})

test('parallel verification rejects invalid worker counts and mixed verification modes before dispatch',async()=>{
  const {installVerifyCommand,runEntryChecks}=await import('../commands/install/install-verify-cli.ts')
  const id='cli:user/added/'+'a'.repeat(24)
  for(const jobs of ['0','-1','1.1','101','1e2','01','NaN',' '])
    await assert.rejects(installVerifyCommand([id,'--jobs',jobs]),/jobs/)
  await assert.rejects(installVerifyCommand([id,'--jobs','2','--jobs','3']),/duplicate/)
  await assert.rejects(installVerifyCommand(['skill:source/example/count','--jobs','2']),/--jobs/)
  await assert.rejects(runEntryChecks([id],undefined,{jobs:2,repairRounds:1}),/--jobs/)
  await assert.rejects(runEntryChecks([id],undefined,{jobs:2,recoverLock:{}}),/--jobs/)
})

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

test('module-level argparse is a single script, never a set of independently invocable functions',async t=>{
  const marker=join(workspace(t),'executed')
  const script='import argparse as ap\nparser=ap.ArgumentParser()\nargs=parser.parse_args()\n'+py+
    'open('+JSON.stringify(marker)+',"w").close()\n'
  const entries=async s=>inspectPythonFiles({'tool.py':s})
  const [entry]=await entries(script)
  const declared=await inspectPythonFiles({'tool.py':script},'declarations')
  assert.deepEqual(declared.map(e=>e.name),[null,'add'])
  assert.deepEqual(declared[0],entry)
  assert.equal(entry.name,null)
  assert.ok(script.includes(entry.signature))
  assert.deepEqual((await entries(script)).map(e=>e.name),[null])
  assert.deepEqual(await entries(script.replace('ArgumentParser()','ArgumentParser(add_help=False)')),[])
  assert.deepEqual((await entries(script.replace('parse_args()','parse_args([])'))).map(e=>e.name),['add'])
  assert.deepEqual((await entries(script.replace('ap.ArgumentParser()','other.Parser()'))).map(e=>e.name),['add'])
  assert.deepEqual((await entries('from argparse import ArgumentParser as P\np=P()\na,b=p.parse_known_args()\n'+py)).map(e=>e.name),[null])
  assert.deepEqual((await entries('import argparse\n'+py+'if __name__=="__main__":\n    p=argparse.ArgumentParser()\n    p.parse_args()\n')).map(e=>e.name),[null,'add'])
  const captured=await captureWebOrRepoSource(root+'/tree/'+sha,remote(script))
  assert.deepEqual(routeSources(parsePaperInput({materials:[captured],targetType:'auto'})).bins.map(b=>b.command.python.name),[null])
  assert(!existsSync(marker))
})

test('import-time argparse in a called helper or constructor keeps only the native command',async t=>{
  const marker=join(workspace(t),'executed')
  const scan=async code=>inspectPythonFiles({'tool.py':code})
  const script=['import argparse as ap','class Options:',
    '    def parse(self):','        p=ap.ArgumentParser()','        self.result=p.parse_args()',
    '    def __init__(self):','        self.parse()','cfg=Options()',
    'def add(x,y): return x+y','if __name__=="__main__":','    open('+JSON.stringify(marker)+',"w").close()'].join('\n')
  const [entry]=await scan(script)
  assert.equal(entry.name,null)
  assert.equal(entry.signature,'__main__')
  assert.equal((await scan(script)).length,1)
  const declared=await inspectPythonFiles({'tool.py':script},'declarations')
  assert.deepEqual(declared.filter(e=>e.name===null),[entry])
  assert.ok(declared.some(e=>e.name==='add'))
  const helper='from argparse import ArgumentParser as P\ndef configure():\n    p=P()\n    return p.parse_known_args()\n'
  assert.deepEqual((await scan(helper+'settings=configure()\n'+py)).map(e=>e.name),[null])
  for(const variant of [script.replace('parse_args()','parse_args([])'),script.replace('self.parse()','pass'),
    script.replace('cfg=Options()','if __name__=="__main__": cfg=Options()'),
    script.replace('cfg=Options()','Options=custom\ncfg=Options()'),
    script.replace('ap.ArgumentParser()','other.Parser()'),helper+py]) {
    assert.ok((await scan(variant)).some(e=>e.name==='add'))
  }
  assert.deepEqual(await scan(script.replace('ArgumentParser()','ArgumentParser(add_help=False)')),[])
  assert.equal(existsSync(marker),false)
})

test('guarded imports never mask detection of a startup argument reader in the same scan',async()=>{
  const {importRefs}=await import('../commands/create/paper2plugin/python-entries.ts')
  const scanner=await importRefs({
    'a.py':'try:\n    import optional_feature\nexcept ImportError:\n    optional_feature = None\n',
    'b.py':'from argparse import ArgumentParser\ndef configure():\n    p=ArgumentParser()\n    return p.parse_args()\nargs=configure()\n',
    'c.py':'import argparse\ndef main():\n    p=argparse.ArgumentParser()\n    p.parse_args()\nif __name__=="__main__": main()\n',
  })
  assert.equal(scanner.get('b.py').readsArguments,true)
  assert.equal(scanner.get('c.py').readsArguments,undefined)
})

test('a command initialized through a class gets its real argv and no guessed function schema',async t=>{
  const dir=workspace(t)
  const script=['import argparse','class Settings:','    def __init__(self):',
    '        p=argparse.ArgumentParser()','        p.add_argument("--items",type=int,required=True)',
    '        self.options=p.parse_args()','cfg=Settings()','def double(n): return 2*n',
    'if __name__=="__main__":','    print(double(cfg.options.items))'].join('\n')
  const {graph}=await build(script)
  assert.equal(graph.nodes[0].runStatus,'formal')
  assert.equal(graph.nodes[0].interface.coverage,'missing')
  const row=read(join(dir,'inventory/index.json')).entries[0]
  const details=read(join(dir,'inventory',row.installationCheck.report)).outcome.plan.details
  if(process.platform==='win32')return
  const result=spawnSync(details.shimPath,['--items','7'],{encoding:'utf8',timeout:10000})
  assert.equal(result.status,0,result.stderr)
  assert.equal(result.stdout.trim(),'14')
})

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
  assert.deepEqual(pythonPaths({tree:[...tree,...['../other.py','tests/test_x.py','setup.py',
    'cached/Lib/site-packages/vendor/helpers.py','cached/lib/python3.11/dist-packages/helper.py',
    'embedded/pyvenv.cfg','embedded/Scripts/local.py'].map(path=>({...tree[0],path})),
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

test('reviewed set arguments use JSON arrays in the graph, the verifier and the installed launcher',async t=>{
  const dir=workspace(t)
  const {pythonArtifact}=await import('../commands/create/generated-python-install.ts')
  const {checkPythonInputs}=await import('../commands/create/paper2plugin/python-cases.ts')
  const code='from __future__ import annotations\n'+
    'def summarize(tokens: set[str], sizes: frozenset[int], flags: set[bool], items: list[str]):\n'+
    '    assert type(tokens) is set and type(sizes) is frozenset and type(flags) is set\n'+
    '    return [sorted(tokens | {"z"}), sorted(sizes), len(flags), items]\n'
  const {graph}=await build(code)
  const row=read(join(dir,'inventory/index.json')).entries[0]
  const {spec,digest}=pythonArtifact(row)
  const types=graph.interfaces.interfaces[0].inputs.map(f=>[f.path,f.type,f.itemType])
  assert.deepEqual(types,[['/tokens','array','string'],['/sizes','array','integer'],['/flags','array','boolean'],['/items','array','string']])
  assert.deepEqual(spec.argumentAdapters.map(a=>a.path),['tokens','sizes','flags'])
  const input={tokens:['x','x'],sizes:[2,2,1],flags:[true,true,false],items:['x','x']}
  const empty={tokens:[],sizes:[],flags:[],items:[]}
  assert.deepEqual(checkPythonInputs(spec.python,[input,empty],spec.argumentAdapters),[input,empty])
  const changed=structuredClone(row)
  const material=changed.materials.find(f=>f.source==='paper.json')
  const meta=JSON.parse(material.content)
  meta.argumentAdapters[0].path='items'
  material.content=JSON.stringify(meta)
  assert.throws(()=>pythonArtifact(changed),/reviewed signature/)
  delete meta.argumentAdapters
  material.content=JSON.stringify(meta)
  assert.notEqual(pythonArtifact(changed).digest,digest)
  assert.equal(cli(['install','verify',row.id,'--json']).ready,true)
  if(process.platform==='win32')return
  const bin=cli(['install',row.id,'--no-user-path','--allow-unreviewed','--json']).plan.details.shimPath
  const call=data=>spawnSync(bin,['--json',JSON.stringify(data)],{encoding:'utf8',timeout:10000})
  assert.deepEqual(JSON.parse(call(input).stdout).result,[['x','z'],[1,2],2,['x','x']])
  assert.deepEqual(JSON.parse(call(empty).stdout).result,[['z'],[],0,[]])
  for(const invalid of [{tokens:'x'},{tokens:[null]},{sizes:[true]},{sizes:[1.5]},{sizes:[2**53]},{flags:[1]}]){
    const args={...input,...invalid}
    assert.throws(()=>checkPythonInputs(spec.python,[args,empty],spec.argumentAdapters))
    const bad=call(args)
    assert.equal(bad.status,2)
    assert.match(bad.stderr,new RegExp(Object.keys(invalid)[0]+' requires a JSON array'))
  }
})

const modelSource=[
  'from __future__ import annotations','from pydantic import BaseModel as Model, Field',
  'class Count(Model):','    size: int = Field(description="PRIVATE_DEFINITION")','    empty: bool',
  'def measure(text: str) -> Count:','    """Return length and whether the text is empty."""',
  '    row = Count(size=len(text),empty=not text)',
  '    if text=="wrong": return {"size":5,"empty":False}',
  '    if text=="extra": row.__dict__["unexpected"]=True',
  '    if text=="type": row.__dict__["size"]=False',
  '    if text=="unsafe": row.__dict__["size"]=2**53',
  '    return row',''].join('\n')

test('Python result models require unambiguous direct declarations and never execute during discovery',async t=>{
  const dir=workspace(t)
  const marker=join(dir,'ran')
  const scan=async source=>(await inspectPythonFiles({'model.py':source}))[0]
  const entry=await scan('open('+JSON.stringify(marker)+',"w").close()\n'+modelSource)
  assert.equal(existsSync(marker),false)
  assert.deepEqual(entry.resultModel,{kind:'pydantic',fields:[
    {name:'size',annotation:'int',quote:'size: int'},{name:'empty',annotation:'bool',quote:'empty: bool'}]})
  const alias=modelSource.replace('from pydantic import BaseModel as Model, Field','import pydantic as pd')
    .replace('(Model)','(pd.BaseModel)').replace('= Field','= pd.Field')
  assert.deepEqual((await scan(alias)).resultModel,entry.resultModel)
  for(const code of [
    modelSource.replace('pydantic','other'),modelSource.replace('pydantic','.pydantic'),
    modelSource.replace('class Count','Model = object\nclass Count'),modelSource+'Count = object\n',
    modelSource.replace('class Count','@decorate\nclass Count'),modelSource.replace('(Model)','(Model, Other)'),
    modelSource.replace('empty: bool','empty: SecretStr'),modelSource.replace('empty: bool','_private: bool'),
    modelSource.replace('empty: bool','size: int'),modelSource.replace('empty: bool','empty: bool\n    def model_dump(self): return {}'),
    modelSource.replace('description=', 'alias='),modelSource.replace('Field(description=', 'other(description='),
    modelSource.replace('-> Count','-> list[Count]'),modelSource.replace('-> Count','-> Other')
  ])assert.equal((await scan(code)).resultModel,undefined)
})

async function resultFixture(code=modelSource){
  const {pythonBin,pythonArgumentAdapters}=await import('../commands/create/paper2plugin/python-entries.ts')
  const [python]=await inspectPythonFiles({'model.py':code})
  const bin=pythonBin(root,'',python)
  const source={repository:root,revision:sha}
  const row=entry=>({id:'cli:user/added/'+'1'.repeat(24),version:'2'.repeat(64),stableId:'paper-python:'+'3'.repeat(64),
    entry:{type:'cli',name:bin,source},
    materials:[{source:'paper.json',content:JSON.stringify({...source,directory:'',bin,python:entry,argumentAdapters:pythonArgumentAdapters(entry)})},
      {source:'source.py',content:code}]})
  return {python,row,source}
}

test('an explicit Python JSON refresh updates only the selected command at the frozen revision',async t=>{
  workspace(t)
  const {revisePythonSource,refreshedJsonCommand}=await import('../commands/create/paper2plugin/python-revision.ts')
  const {probeCommands}=await import('../commands/create/paper2plugin/python-entries.ts')
  const code='import pathlib as pl\n'+
    'def label(file: pl.Path):\n    return file.name\n'+
    'def stem(file: pl.Path):\n    return file.stem\n'
  const material=await captureWebOrRepoSource(blob,remote(code))
  const probe=material.repoProbe
  const legacy=probe.pythonEntries.map(({typeImports,...rest})=>rest)
  probe.pythonEntries=legacy
  const target='label'
  const input={...parsePaperInput({materials:[material],targetType:'auto'}),reviseTarget:target,offline:true}
  const bins=probeCommands(probe).map(command=>({command,ref:command.python.name,probeIndex:0}))
  const items=bins.map(({ref})=>({id:ref,type:'cli',decision:'generate',binRef:ref}))
  const receipt={routingPlan:{items,bins},outcomes:items.map(({id})=>({id,outcome:'generated'}))}
  const original=structuredClone(receipt)
  const refresh=data=>revisePythonSource(data,{},receipt,['recheck JSON types'],()=>assert.fail('remote scan'),'refresh')
  const plan=await refresh(input)
  assert.deepEqual(receipt,original)
  assert.deepEqual(plan.items,items)
  const command=plan.bins.find(b=>b.ref===target).command
  const selected=legacy.find(p=>p.name===target)
  const {typeImports,...unchanged}=command.python
  assert.deepEqual(typeImports,[{annotation:'pl.Path',type:'pathlib.Path'}])
  assert.deepEqual(unchanged,selected)
  assert.deepEqual(plan.bins.find(b=>b.ref==='stem'),original.routingPlan.bins.find(b=>b.ref==='stem'))
  assert.deepEqual(probeCommands(input.materials[0].repoProbe),plan.bins.map(b=>b.command))
  assert.equal(await refresh(input),undefined)
  const oldProbe={...probe,pythonEntries:legacy}
  assert.equal(await refreshedJsonCommand({...oldProbe,samples:{...probe.samples,[selected.path]:code+'# changed\n'}},selected),undefined)
  assert.equal(await refreshedJsonCommand({...oldProbe,pythonEntries:[...legacy,selected]},selected),undefined)
  assert.equal(await refreshedJsonCommand(oldProbe,{...selected,returns:'int'}),undefined)
})

test('Python native adapters resolve direct imports without executing modules or changing old signatures',async t=>{
  const marker=join(workspace(t),'executed')
  const {pythonArgumentAdapters,readPythonArgumentAdapters}=await import('../commands/create/paper2plugin/python-entries.ts')
  const subject='def project(values: pd.DataFrame, dest: P) -> pd.DataFrame:\n    return values\n'
  const code='from __future__ import annotations\nimport pandas as pd\nfrom pathlib import Path as P\n'+
    'open('+JSON.stringify(marker)+',"w").close()\n'+subject
  const scan=async(text,reviewed)=>(await inspectPythonFiles({'model.py':text},'declarations',undefined,reviewed))[0]
  const python=await scan(code)
  const expected=[{path:'values',nativeType:'pandas.DataFrame'},{path:'dest',nativeType:'pathlib.Path'}]
  assert.deepEqual(pythonArgumentAdapters(python),expected)
  assert.deepEqual(readPythonArgumentAdapters(python,expected),expected)
  const {typeImports,...prior}=python
  assert.deepEqual(await scan(code,[prior]),prior)
  assert.deepEqual(await scan(code,[python]),python)
  assert.equal(readPythonArgumentAdapters(prior,undefined),undefined)
  for(const bad of [undefined,[],expected.slice(0,1),expected.toReversed()]){
    assert.throws(()=>readPythonArgumentAdapters(python,bad),/reviewed signature/)
  }
  for(const malformed of [[],[...typeImports,typeImports[0]],[{annotation:'Unused',type:'pathlib.Path'}],
    [{annotation:'pd.DataFrame',type:'pathlib.Path'}],[{annotation:'P',type:'other'}]]){
    assert.throws(()=>readPythonArgumentAdapters({...python,typeImports:malformed},expected),/type import/)
  }
  for(const text of [subject,'from other import Path as P\n'+subject,code+'from other import *\n',
    code+'pd = P = object\n',code.replace('import pandas','import other').replace('from pathlib','from .pathlib'),
    code.replaceAll('pd.DataFrame','list[pd.DataFrame]').replace('dest: P','dest: P | None')]){
    assert.equal((await scan(text)).typeImports,undefined)
  }
  const method=await scan('from pandas import DataFrame as Table\nimport pathlib as pl\nclass Report:\n'+
    '    def __init__(self, folder: pl.Path): self.folder=folder\n    def project(self, items: Table) -> Table: return items\n')
  assert.deepEqual(pythonArgumentAdapters(method),[{path:'init/folder',nativeType:'pathlib.Path'},{path:'args/items',nativeType:'pandas.DataFrame'}])
  assert.equal(existsSync(marker),false)
})

test('Python native adapters share one JSON shape across graph, case inputs and independent results',async t=>{
  workspace(t)
  const {pythonInterfaceStore}=await import('../core/graph/python-interfaces.ts')
  const {checkPythonInputs,derivePythonChecks}=await import('../commands/create/paper2plugin/python-cases.ts')
  const {pythonArtifact}=await import('../commands/create/generated-python-install.ts')
  const {python,row,source}=await resultFixture('from pandas import DataFrame\n'+
    'def project(rows: DataFrame, ids: set[int]) -> DataFrame:\n    return rows\n')
  const r=row(python),{spec}=pythonArtifact(r)
  const {interfaces:[contract]}=await pythonInterfaceStore({implementations:[{id:r.id,type:'cli',source,userEntry:{version:r.version}}]},[r])
  const type=f=>[f.path,f.type,f.itemType]
  assert.deepEqual(contract.inputs.map(type),[['/rows','array','object'],['/ids','array','integer']])
  assert.deepEqual(contract.outputs[0].fields.map(type),[['/result','array','object']])
  const inputs=[{rows:[{a:'b',n:1},{n:2,a:'z'}],ids:[1,2]},{rows:[{n:null}],ids:[]}]
  assert.deepEqual(checkPythonInputs(python,inputs,spec.argumentAdapters),inputs)
  for(const rows of [1,[],[1],[{}],[{a:1},{b:1}],[{' ':null}],[{a:[]}],[{a:{}}],[{a:2**53}]]){
    assert.throws(()=>checkPythonInputs(python,[{...inputs[0],rows},inputs[1]],spec.argumentAdapters))
  }
  const derive=make=>derivePythonChecks({python,argumentAdapters:spec.argumentAdapters,requirements:[],entryId:r.id},stage=>(message,parse)=>{
    const info=JSON.parse(message.split('<python_contract>\n')[1].split('\n</python_contract>')[0])
    assert.deepEqual(info.jsonArguments.map(r=>r.path),['rows'])
    assert.deepEqual(info.jsonArrays.map(r=>r.path),['ids'])
    assert.match(info.jsonResult,/JSON/)
    if(stage==='5-02-python')return parse({inputs})
    const values=JSON.parse(message.split('<inputs>\n')[1].split('\n</inputs>')[0])
    return parse({expected:values.map(make)})
  })
  assert.deepEqual((await derive(x=>x.rows)).data.cases.map(c=>c.expected),inputs.map(x=>x.rows))
  await assert.rejects(derive(()=>({a:1})),/array of records/)
})

test('installed Python native tables round-trip missing numbers and reject lossy results in a pinned environment',{
  skip:!process.env.DSH_MED_TEST_PAPER_PANDAS_LOCK || process.platform!=='linux' || !existsSync('/usr/bin/bwrap')
},async t=>{
  const home=workspace(t)
  for(const [key,value] of Object.entries({DSH_MED_PYTHON_WHEEL_LOCK:process.env.DSH_MED_TEST_PAPER_PANDAS_LOCK,
    DSH_MED_PYTHON_PROBE_SANDBOX:'bwrap',DSH_MED_OFFLINE:'1'})){
    const old=process.env[key]
    process.env[key]=value
    t.after(()=>{if(old===undefined)delete process.env[key];else process.env[key]=old})
  }
  const {pythonArtifact,prepareGeneratedPython,planGeneratedPython,pythonSource,installedProbeHost}=await import('../commands/create/generated-python-install.ts')
  const {runPythonProbe,pythonProbeEnvironment}=await import('../commands/create/python-grants.ts')
  const {python,row}=await resultFixture('from __future__ import annotations\nimport pandas as pd\n'+
    'def shape(rows: pd.DataFrame, mode: str) -> pd.DataFrame:\n'+
    '    if mode == "index": return rows.set_index("label")\n'+
    '    if mode == "columns": rows.columns=["label","label"]\n'+
    '    if mode == "infinite": rows["value"]=float("inf")\n'+
    '    if mode == "nested": rows["value"]=[[], []]\n'+
    '    if mode == "scalar": return 0\n'+
    '    return rows\n')
  const {wheelLock}=await import('../commands/create/python-wheels.ts')
  const a=pythonArtifact(row(python)),opts={generatedPythonArtifact:a,dshHome:home,type:'cli',pythonWheelLock:await wheelLock()}
  const plan=await planGeneratedPython(pythonSource(a),opts)
  assert.ok(plan.details.pythonWheelLockSha256)
  const {command,args}=await prepareGeneratedPython(plan,opts)
  const host=installedProbeHost(a)
  assert.ok(host)
  const rows=[{label:'a',value:3},{label:'b',value:null}]
  const call=mode=>runPythonProbe([command,...args,'--json',JSON.stringify({rows,mode})],plan.destination,
    {cwd:home,env:pythonProbeEnvironment(),timeoutMs:30000,maxOutputBytes:8192},host)
  const good=await call('normal')
  assert.equal(good.exitCode,0,good.stderr)
  assert.deepEqual(JSON.parse(good.stdout),{result:rows})
  for(const [mode,reason] of Object.entries({index:/index/,columns:/columns/,infinite:/finite JSON/,nested:/scalar cells/,scalar:/expected a data frame/})){
    const bad=await call(mode)
    assert.notEqual(bad.exitCode,0)
    assert.equal(bad.stdout,'')
    assert.match(bad.stderr,reason)
  }
})

test('installed Python native path adapters require existing relative files or directories without symlinks',async t=>{
  const dir=workspace(t)
  const {pythonArtifact,prepareGeneratedPython,planGeneratedPython,pythonSource}=await import('../commands/create/generated-python-install.ts')
  const {checkPythonInputs}=await import('../commands/create/paper2plugin/python-cases.ts')
  const {python,row}=await resultFixture('from __future__ import annotations\nimport pathlib as pl\n'+
    'class Describe:\n    def __init__(self, folder: pl.Path): self.folder=folder\n'+
    '    def label(self, file: pl.Path, keep: set[str]):\n'+
    '        return [self.folder.is_dir(), file.name, file.is_file(), sorted(keep)]\n')
  const a=pythonArtifact(row(python)),opts={generatedPythonArtifact:a,dshHome:dir,type:'cli',verificationMode:'installation'}
  const {command,args}=await prepareGeneratedPython(await planGeneratedPython(pythonSource(a),opts),opts)
  const call=data=>spawnSync(command,[...args,...(data?['--json',JSON.stringify(data)]:['--help'])],{cwd:dir,encoding:'utf8',timeout:15000})
  const input=file=>({init:{folder:'sample'},args:{file,keep:['x','x']}})
  mkdirSync(join(dir,'sample'))
  writeFileSync(join(dir,'sample','a.txt'),'a')
  assert.match(call().stdout,/existing relative/)
  const good=input('sample/a.txt'),result=call(good)
  assert.equal(result.status,0,result.stderr)
  assert.deepEqual(JSON.parse(result.stdout).result,[true,'a.txt',true,['x']])
  for(const bad of ['','.',null,'../a','x//y','x/../a','/tmp/a','C:\\a','a\nb']){
    assert.throws(()=>checkPythonInputs(python,[good,input(bad)],a.spec.argumentAdapters),/relative path/)
    assert.equal(call(input(bad)).status,2)
  }
  assert.equal(call(input('sample/missing')).status,2)
  if(process.platform!=='win32'){
    symlinkSync('sample',join(dir,'alias'))
    assert.equal(call(input('alias/a.txt')).status,2)
  }
})

test('Python result fields follow the reviewed revision through graph, installer and independent checks',async t=>{
  const dir=workspace(t)
  const {python,row,source}=await resultFixture()
  const {pythonInterfaceStore}=await import('../core/graph/python-interfaces.ts')
  const {derivePythonChecks}=await import('../commands/create/paper2plugin/python-cases.ts')
  const {pythonArtifact,prepareGeneratedPython,planGeneratedPython,pythonSource}=await import('../commands/create/generated-python-install.ts')
  const {resultModel,...original}=python
  const graph=async entry=>{
    const r=row(entry)
    const store=await pythonInterfaceStore({implementations:[{id:r.id,type:'cli',source,userEntry:{version:r.version}}]},[r])
    return store.interfaces[0].outputs[0].fields
  }
  const fields=await graph(python)
  assert.deepEqual(fields.map(f=>[f.path,f.type]),[['/result','object'],['/result/size','integer'],['/result/empty','boolean']])
  assert.equal(fields[1].evidence[0].quote,'size: int')
  assert.equal((await graph(original))[0].type,'unknown')
  assert.notEqual(pythonArtifact(row(python)).digest,pythonArtifact(row(original)).digest)
  const forged=structuredClone(python)
  forged.resultModel.fields[0].name='other'
  assert.throws(()=>pythonArtifact(row(forged)),/invalid Python result field/)
  forged.resultModel.fields[0].quote='other: int'
  await assert.rejects(graph(forged),/does not match its source/)
  const a=pythonArtifact(row(forged)),opts={generatedPythonArtifact:a,dshHome:dir,type:'cli',verificationMode:'installation'}
  await assert.rejects(prepareGeneratedPython(await planGeneratedPython(pythonSource(a),opts),opts),/unverified Python entry/)
  const derive=make=>derivePythonChecks({python,requirements:[],entryId:'test'},stage=>(message,parse)=>{
    assert.doesNotMatch(message,/PRIVATE_DEFINITION|__dict__|unexpected/)
    const contract=JSON.parse(message.split('<python_contract>\n')[1].split('\n</python_contract>')[0])
    assert.deepEqual(contract.resultFields,resultModel.fields.map(({name,annotation})=>({name,annotation})))
    if(stage==='5-02-python')return parse({inputs:[{text:'abc'},{text:''}]})
    const rows=JSON.parse(message.split('<inputs>\n')[1].split('\n</inputs>')[0])
    return parse({expected:rows.map(({text})=>make(text))})
  })
  const result=await derive(text=>({size:text.length,empty:!text}))
  assert.deepEqual(result.data.cases.map(c=>c.expected),[{size:3,empty:false},{size:0,empty:true}])
  for(const bad of [1,{size:0},{empty:true,size:'0'},{size:0,empty:true,extra:1}])await assert.rejects(derive(()=>bad))
})

test('installed Python result model returns exact scalar JSON and rejects unreviewed values',async t=>{
  const dir=workspace(t)
  const {python,row}=await resultFixture()
  const {pythonArtifact,prepareGeneratedPython,planGeneratedPython,pythonSource}=await import('../commands/create/generated-python-install.ts')
  const a=pythonArtifact(row(python)),opts={generatedPythonArtifact:a,dshHome:dir,type:'cli',verificationMode:'installation'}
  const {command,args}=await prepareGeneratedPython(await planGeneratedPython(pythonSource(a),opts),opts)
  const run=argv=>spawnSync(command,argv,{encoding:'utf8',timeout:15000})
  if(run(['-I','-B','-c','import pydantic']).status!==0)return t.skip('requires local Pydantic')
  const invoke=text=>run([...args,'--json',JSON.stringify({text})])
  for(const text of ['','abc']){
    const r=invoke(text)
    assert.equal(r.status,0,r.stderr)
    assert.deepEqual(JSON.parse(r.stdout),{result:{size:text.length,empty:!text}})
  }
  for(const text of ['wrong','extra','type','unsafe']){
    const r=invoke(text)
    assert.notEqual(r.status,0)
    assert.equal(r.stdout,'')
    assert.match(r.stderr,/TypeError: result .*reviewed/)
  }
})

test('JSON arrays for instance arguments preserve separate constructor and method contracts',async t=>{
  const dir=workspace(t)
  const {pythonArgumentAdapters}=await import('../commands/create/paper2plugin/python-entries.ts')
  const {pythonArtifact}=await import('../commands/create/generated-python-install.ts')
  const {checkPythonInputs}=await import('../commands/create/paper2plugin/python-cases.ts')
  const code='class Merge:\n'+
    '    def __init__(self, values: set[str]):\n        self.names = values\n'+
    '    def combine(self, values: frozenset[int], normal: list[int]):\n'+
    '        return [len(self.names | {"z"}), len(values | {0}), normal]\n'
  const {graph}=await build(code)
  const row=read(join(dir,'inventory/index.json')).entries[0]
  const {spec}=pythonArtifact(row)
  assert.deepEqual(spec.argumentAdapters.map(a=>a.path),['init/values','args/values'])
  assert.deepEqual(graph.interfaces.interfaces[0].inputs.map(f=>f.path).sort(),['/args/normal','/args/values','/init/values'])
  const args={init:{values:['a','a']},args:{values:[1,1,2],normal:[1,1]}}
  const other={init:{values:[]},args:{values:[],normal:[]}}
  checkPythonInputs(spec.python,[args,other],spec.argumentAdapters)
  assert.throws(()=>checkPythonInputs(spec.python,[args,{...other,init:{values:[1]}}],spec.argumentAdapters),/init\.values/)
  assert.throws(()=>checkPythonInputs(spec.python,[args,{...other,args:{...other.args,values:['1']}}],spec.argumentAdapters),/args\.values/)
  assert.equal(pythonArgumentAdapters({name:'plain',parameters:['tuple[int]','set','set[X]','abc.Set[str]','list[str]','set[str] | None']
    .map((annotation,i)=>({name:'p'+i,annotation,required:true}))}),undefined)
  if(process.platform==='win32')return
  const bin=cli(['install',row.id,'--no-user-path','--allow-unreviewed','--json']).plan.details.shimPath
  const result=spawnSync(bin,['--json','-'],{encoding:'utf8',timeout:10000,input:JSON.stringify(args)})
  assert.equal(result.status,0,result.stderr)
  assert.deepEqual(JSON.parse(result.stdout).result,[2,3,[1,1]])
})

test('immutable installation evidence handles simultaneous writers without replacing bytes or following symlinks',async t=>{
  const dir=workspace(t)
  const {saveImmutableIntake}=await import('../core/shared/fs-lock.js')
  const {symlinkSync,statSync,readdirSync}=await import('node:fs')
  const file=join(dir,'install.json'),proof=Buffer.from('{"report":1}\n')
  await Promise.all(Array.from({length:5},()=>saveImmutableIntake(file,proof)))
  const first=statSync(file)
  await saveImmutableIntake(file,Buffer.from(proof))
  assert.equal(statSync(file).ino,first.ino)
  await assert.rejects(saveImmutableIntake(file,Buffer.from('{"report":2}\n')),/immutable record/)
  const link=join(dir,'link.json')
  symlinkSync(file,link)
  await assert.rejects(saveImmutableIntake(link,proof),/symlink/i)
  assert.deepEqual(readFileSync(file),proof)
  assert(!readdirSync(dir).some(f=>f.endsWith('.tmp')))
})

test('only a local, exact entry and version grant forwards names to startup and JSON checks',async t=>{
  const dir=workspace(t)
  const {parsePythonGrants,pythonGrant,pythonProbeEnvironment}=await import('../commands/create/python-grants.js')
  const {symlinkSync}=await import('node:fs')
  const ref='MATH_API_KEY',other='OTHER_API_KEY',config='DSH_MED_PYTHON_GRANTS'
  const value='PRIVATE_TEST_VALUE_ONLY'
  const original=[ref,other,config].map(k=>[k,process.env[k]])
  t.after(()=>{for(const [k,v] of original) if(v===undefined)delete process.env[k];else process.env[k]=v})
  process.env[ref]=value
  process.env[other]='never-forward'
  delete process.env[config]
  const code=[
    'import os',
    'if "OTHER_API_KEY" in os.environ or "DSH_MED_PYTHON_GRANTS" in os.environ: raise RuntimeError("broad environment")',
    'if not os.getenv("MATH_API_KEY"): raise ValueError("missing MATH_API_KEY")',
    'if os.getenv("MATH_API_KEY").startswith("ECHO"): raise ModuleNotFoundError("No module named \\\'"+os.getenv("MATH_API_KEY")+"\\\'")',
    py,
  ].join('\n')
  const initial=await build(code,2)
  const {entryId,version}=initial.graph.nodes[0]
  const spec={entryId,version,envRefs:[ref]}
  const wire=row=>({schemaVersion:1,entries:[row]})
  const schema=read('docs/schemas/paper-python-grants.schema.json')
  assert(new Ajv2020({strict:false}).compile(schema)(wire(spec)))
  assert.throws(()=>pythonProbeEnvironment(parsePythonGrants(wire(spec))[0]),/unverified/)
  for(const bad of [{...spec,value},{...spec,envRefs:['PATH']},{...spec,envRefs:['PYTHONPATH']},
    {...spec,envRefs:[ref,ref]},{...spec,envRefs:['DSH_MED_PYTHON_GRANTS']}]) assert.throws(()=>parsePythonGrants(wire(bad)))
  assert.throws(()=>parsePythonGrants({schemaVersion:1,entries:[spec,spec]}))
  const file=join(dir,'grants.json')
  const grant=row=>writeFileSync(file,JSON.stringify(wire(row)))
  process.env[config]=file
  const row=read(join(dir,'inventory/index.json')).entries[0]
  grant({...spec,version:'1'.repeat(64)})
  assert.equal(await pythonGrant(row),undefined)
  grant({...spec,entryId:'cli:user/added/'+'2'.repeat(24)})
  assert.equal(await pythonGrant(row),undefined)
  grant({...spec,envRefs:['OTHER_PRIVATE']})
  await assert.rejects(pythonGrant(row),/reviewed/)
  grant(spec)
  if (process.platform!=='win32') {
    process.env[config]=file+'.link'
    symlinkSync(file,process.env[config])
    await assert.rejects(pythonGrant(row),/Invalid/)
    process.env[config]=file
  }
  delete process.env[ref]
  const verify=['install','verify',entryId,'--json']
  assert.deepEqual(cli(verify,2).checks[0].missingResources,[ref])
  process.env[ref]='ECHO_PRIVATE_NAME'
  const hidden=cli(verify,2).checks[0]
  assert(!JSON.stringify(hidden).includes(process.env[ref]))
  assert(!hidden.missingPythonModules)
  process.env[ref]=value
  const cases=join(dir,'checks.json')
  writeFileSync(cases,JSON.stringify({schemaVersion:1,cases:[{input:{x:3},expected:5}]}))
  const passed=cli([...verify,'--checks',cases]).checks[0]
  assert.equal(passed.pythonCheck.passed,true)
  assert.deepEqual(passed.pythonGrantedRefs,[ref])
  const result=cli(['create','build','--draft',initial.graph.draftId,'--resume'])
  const install=read(result.installation.file)
  assertPaperInstall(install)
  const {savePaperInstall}=await import('../commands/create/paper-install.js')
  const archived=join(dir,'second-store')
  const save=()=>savePaperInstall(result.graph,join(dir,'inventory'),archived)
  const copy=await save()
  assert.deepEqual(read(copy.file),install)
  assert.deepEqual(await save(),copy)
  writeFileSync(copy.file,'{}')
  await assert.rejects(save(),/immutable record/)
  assert.deepEqual(read(copy.file),{})
  const record=install.entries[0].config
  assert.deepEqual(record.requiredEnvRefs,[ref])
  assert.deepEqual(record.pythonGrantedRefs,[ref])
  const installed=cli(['install',entryId,'--no-user-path','--allow-unreviewed','--json'])
  assert.deepEqual(installed.plan.details.requiredEnvRefs,[ref])
  assert(!JSON.stringify([installed,result,read(join(dir,'inventory',passed.check.report)),install]).includes(value))
  delete process.env[config]
  const revoked=cli(verify,2).checks[0]
  assert.equal(revoked.trust,'candidate')
  assert(!revoked.pythonGrantedRefs)
})

async function archivePythonResult(dir,first,verification,resumed,policy) {
  const {applyRecheck,reviewedPython}=await import('../../docs/examples/metaharness/paper-components.mjs')
  const {archiveRecheck}=await import('../../docs/examples/metaharness/paper-recheck.mjs')
  const before=first.graph.nodes[0],id=before.entryId
  const next=resumed.graph.nodes[0].entryId
  const index=new Map([[id,{entryId:id,version:before.version,draftId:first.graph.draftId,
    reviewDigest:first.graph.reviewDigest,targetId:before.targetId,type:'cli',status:'candidate',
    artifactVersion:first.outcomes?.[0]?.version,initial:{status:'candidate',reportSha256:before.reportSha256,
      pythonStartupConfigRefs:before.pythonStartupConfigRefs,installationStatus:before.installationStatus}}]])
  const root=join(dir,'archive')
  mkdirSync(root)
  const archive=await archiveRecheck(root,join(dir,'inventory'),join(dir,'formal'),resumed,verification)
  const contexts=new Map()
  if (id!==next) {
    const revisionSource=reviewedPython(first.draft,first.outcomes[0],first.graph)
    contexts.set(id,{revisionSource})
    const incomplete=structuredClone(contexts)
    incomplete.get(id).revisionSource.project.files.push({path:'lost.py',sha256:'a'.repeat(64)})
    await assert.rejects(applyRecheck(index,resumed,verification,undefined,root,{archive,contexts:incomplete}),
      /revision dropped or changed/)
  }
  const check=approvedChecks=>applyRecheck(index,resumed,verification,undefined,root,{archive,contexts,approvedChecks})
  await assert.rejects(check(new Map([[id,undefined]])),/missing approved Python checks/)
  if (policy) await assert.rejects(check(new Map([[id,'1'.repeat(64)]])),/unapproved or changed/)
  assert.equal(index.get(id).status,'candidate')
  await check(new Map(policy?[[id,policy]]:[]))
  assert.equal(index.size,1)
  assert.equal(index.get(next).status,'formal')
  if (id!==next) assert.equal(index.get(next).originalEntryId,id)
  return index.get(next)
}

const configuredPython=[
  'def add(x: int, y: int = 2) -> int:',
  '    """Return the sum of the two integers."""',
  '    import os',
  '    if not os.getenv("MATH_CALL_API_KEY"): raise ValueError("MATH_CALL_API_KEY must be set")',
  '    return x + y',
  '',
].join('\n')

test('a missing setting on first real call can replay the frozen Python case after exact local authorization',async t=>{
  const dir=workspace(t)
  const ref='MATH_CALL_API_KEY',config='DSH_MED_PYTHON_GRANTS'
  const before=[ref,config].map(k=>[k,process.env[k]])
  t.after(()=>{for(const [k,v] of before) if(v===undefined)delete process.env[k];else process.env[k]=v})
  delete process.env[config]
  process.env[ref]='temporary-local-test-value'
  const initial=await build(configuredPython)
  const {entryId,version}=initial.graph.nodes[0]
  assert.equal(initial.pythonVerification.formalStartupOnly,1)
  const id=initial.graph.draftId
  const cases=join(dir,'cases.json'),data={schemaVersion:1,cases:[{input:{x:3},expected:5}]}
  writeFileSync(cases,JSON.stringify(data))
  const first=cli(['create','build','--draft',id,'--accept',initial.graph.reviewDigest,'--checks',cases],2)
  assert.equal(first.graph.nodes[0].runStatus,'candidate')
  assert.deepEqual(first.graph.nodes[0].pythonStartupConfigRefs,[ref])
  assert.equal(first.pythonVerification.failedCases,1)
  assert(first.nextActions.some(a=>a.action==='review-configuration'))
  assert(!first.nextActions.some(a=>a.action==='accept-with-repair' || a.action==='review-checks'))
  process.env[config]=join(dir,'grants.json')
  writeFileSync(process.env[config],JSON.stringify({schemaVersion:1,entries:[{entryId,version,envRefs:[ref]}]}))
  rmSync(cases)
  const verification=cli(['install','verify',entryId,'--json'])
  const resumed=cli(['create','build','--draft',id,'--resume'])
  const row=await archivePythonResult(dir,first,verification,resumed,snapshotDigest(data))
  assert.deepEqual(row.installation.pythonGrantedRefs,[ref])
  assert(!JSON.stringify(row).includes(process.env[ref]))
  const [node]=resumed.graph.nodes
  assert.equal(node.runStatus,'formal')
  assert.equal(node.pythonCheck.sha256,snapshotDigest(data))
  assert.equal(resumed.pythonVerification.formalWithCases,1)
  assert(!JSON.stringify(resumed).includes(process.env[ref]))
  const {paperInstallRecord}=await import('../commands/create/paper-install.ts')
  const report=resumed.draft.localInventory.installationChecks[0].check.report
  const bytes=readFileSync(join(dir,'inventory',report))
  paperInstallRecord(resumed.graph,node,bytes)
  for (const pythonCheck of [undefined,{...node.pythonCheck,sha256:'0'.repeat(64)}]) {
    assert.throws(()=>paperInstallRecord(resumed.graph,{...node,pythonCheck},bytes),/case results/)
  }
})

test('an unavailable module keeps the component candidate with a graph gap',async t=>{
  workspace(t)
  const {graph}=await build('import missing_module_for_paper_test\n'+py,2)
  assert.equal(graph.nodes[0].installationStatus,'candidate')
  assert.equal(graph.nodes[0].runStatus,'candidate')
  assert.equal(graph.readyForReview,false)
  assert.ok(graph.reviewGaps.some(g=>g.startsWith('admission:')))
})

test('startup diagnostics identify the pinned file without including untrusted exception messages',async t=>{
  workspace(t)
  const result=await build('raise FileNotFoundError("private-exception-detail")\n'+py,2)
  const [component]=result.components
  assert.equal(component.status,'candidate')
  assert.match(component.reason,/FileNotFoundError, src\/math_helpers\.py#L1/)
  assert.doesNotMatch(component.reason,/private-exception-detail/)
  assert.equal(component.missingPythonModules,undefined)
})

test('startup diagnosis of a relative script keeps paths private and never supplies files',async t=>{
  workspace(t)
  const source='import runpy\nrunpy.run_path("private-dir/first.py")\nrunpy.run_path("private-dir/second.py")\n'
  const result=await build(source+py,2)
  const [entry]=result.components,[node]=result.graph.nodes
  assert.equal(entry.status,'candidate')
  assert.equal(node.pythonStartupCondition,'input-file')
  assert.equal(node.pythonStartupFile,undefined)
  assert.match(entry.reason,/脚本相对路径参数.*第 2、3 行.*后续调用未验证/)
  assert.doesNotMatch(entry.reason,/private-dir|first\.py|second\.py/)
})

test('startup diagnostics distinguish input tables and output directories without exposing data paths',async t=>{
  workspace(t)
  const table='from types import SimpleNamespace\npd=SimpleNamespace(read_excel=open)\nfile_path="/unavailable/private-input.xlsx"\nframe=pd.read_excel(file_path)\n'
  for(const [source,condition]of [[table,'input-file'],['if True:\n    open("private-dir/report.json","w")\n','output-directory'],
    ['open("./private-dir/pairs.json","r",encoding="utf-8")\n','input-file'],
    ['import json\nsource="/unavailable/private-input.json"\ndata=json.load(open(source, "r", encoding="utf-8"))\n','input-file'],
    ['import json\nsource="/unavailable/private-input.json"\ndata=json.load(open(source, mode="w"))\n',undefined],
    ['open("/unavailable/private-input.json") # json.load(open(source))\n',undefined],
    ['open("/unavailable/private-input.xlsx") # pd.read_excel(path)\n',undefined]]){
    const result=await build(source+py,2)
    const [component]=result.components,[node]=result.graph.nodes
    assert.equal(component.status,'candidate')
    assert.equal(node.pythonStartupCondition,condition)
    assert.equal(node.pythonStartupFile,undefined)
    assert.doesNotMatch(component.reason,/private-dir|private-input/)
  }
})

test('startup JSON feedback locates literal accesses while the missing file still holds admission',async t=>{
  workspace(t)
  const source='import json\nwith open("config.json","r") as handle:\n    data=json.load(handle)\n'+
    'uri=data["backend"]["endpoint"]\naccess=data["backend"]["access_key"]\n'+
    'old=data.get("possibly_private","ignored-value")\n'+py
  const [component]=(await build(source,2)).components
  assert.equal(component.status,'candidate')
  assert.equal(component.pythonStartupFile,'config.json')
  assert.match(component.reason,/backend\.endpoint @ src\/math_helpers\.py#L4/)
  assert.match(component.reason,/backend\.access_key @ src\/math_helpers\.py#L5/)
  assert.doesNotMatch(component.reason,/ignored-value|possibly_private|\/tmp\//)
  assert.equal(component.pythonStartupConfigRefs,undefined)
})

test('startup JSON observation follows a unique module reader, ignoring ambiguous and private fields',async()=>{
  const {startupConfigEvidence}=await import('../commands/create/paper2plugin/python-entries.js')
  const {createHash}=await import('node:crypto')
  const hash=text=>createHash('sha256').update(text).digest('hex')
  const load='import json\nfrom pathlib import Path\nclass Reader:\n    def load(self):\n'+
    '        src=Path(__file__).parent / "client_settings.json"\n        with open(src, encoding="utf-8") as f:\n'+
    '            return json.load(f)\n    def get(self):\n        self.data=self.load()\n        return self.data or {}\n'
  const call='from reader import Reader\nopts=Reader().get()\nport=opts["db"]["port"]\n'+
    'again=opts["db"]["port"]\nbad=opts["sk_opaque"]\nproto=opts["__proto__"]\n'+
    'other=opts["db"][key]\nopts={}\nwrong=opts["different"]\n'
  const where='pkg/reader.py#L6',filename='pkg/client_settings.json'
  const inspect=(code=load,consumer=call,file=filename,loc=where,extra={})=>{
    const sources={'pkg/reader.py':code,'pkg/run.py':consumer,...extra}
    return startupConfigEvidence({files:Object.entries(sources).map(([path,s])=>({path,sha256:hash(s)}))},sources,loc,file)
  }
  const evidence=await inspect()
  assert.deepEqual(evidence,{origin:'module-directory',location:where,sourceSha256:hash(load),
    fields:[{key:'db.port',location:'pkg/run.py#L3',sourceSha256:hash(call)}]})
  for(const fault of [
    [load,call,'../client_settings.json'],[load,call,filename,'pkg/reader.py#L5'],
    [load,call,filename,where,{'other/reader.py':load}],
    [load+'open=write\n'],[load.replace('encoding=', '"w", encoding=')],
    [load.replace('return self.data','self.data={}\n        return self.data')],
    [load.replace('json.load(f)','json.loads(f.read())')],[load,call.replace('from reader','from package.reader')],
    [load,call.replace('opts=Reader','Reader=other\nopts=Reader')]
  ])assert.equal(await inspect(...fault),undefined)
  await assert.rejects(startupConfigEvidence({files:[{path:'pkg/reader.py',sha256:hash(load)}]},
    {'pkg/reader.py':load+'# changed'},where,filename),/does not match/)
})

test('startup configuration is a reviewed relative filename, never an arbitrary missing path',async t=>{
  workspace(t)
  const text='from pathlib import Path\nPath(__file__).with_name("service_settings.yaml").read_text()\n'+py
  const result=await build(text,2)
  const [component]=result.components
  assert.equal(component.status,'candidate')
  assert.equal(component.pythonStartupFile,'src/service_settings.yaml')
  assert.equal(component.pythonStartupConfigRefs,undefined)
  assert.match(component.reason,/src\/service_settings\.yaml/)
  assert.doesNotMatch(component.reason,/source\.py|\/tmp\//)
  assert.equal(result.graph.nodes[0].pythonStartupFile,component.pythonStartupFile)
  assert.ok(result.nextActions.some(a=>a.action==='review-configuration' && a.description.includes(component.pythonStartupFile)))
  assert.ok(!result.nextActions.some(a=>['retry-checks','accept-with-repair'].includes(a.action)))
  for(const line of [
    'raise FileNotFoundError("Config file not found: /tmp/private.yaml")',
    'raise FileNotFoundError("File not found: "+str(Path(__file__).with_name("private"+".yaml")))',
    'raise FileNotFoundError("File not found: "+str(Path(__file__).with_name("private.yaml").parent / ".." / "private.yaml"))'
  ]) {
    const other=await build('from pathlib import Path\n'+line+'\n'+py,2)
    assert.equal(other.components[0].pythonStartupFile,undefined)
    assert.doesNotMatch(other.components[0].reason,/private\.yaml/)
  }
})

test('startup distinguishes relative input reads and output writes without recording unreviewed paths',async t=>{
  workspace(t)
  for (const [line,hint] of [
    ["with open('./private_inputs/table.json', 'r', encoding='utf-8') as f:\n    pass",'按相对路径读取输入'],
    ['import json\nif True:\n    json.dump({}, open("private_outputs/result.json", mode="w"), indent=2)','按相对路径写入输出'],
    ['path="private_inputs/table.json"\nopen(path)',undefined],
    ['open("../private_inputs/table.json")',undefined],
  ]) {
    const result=await build(line+'\n'+py,2)
    const [component]=result.components
    assert.equal(component.status,'candidate')
    assert.equal(component.pythonStartupFile,undefined)
    assert.equal(result.graph.nodes[0].pythonStartupFile,undefined)
    assert.match(component.reason,/FileNotFoundError/)
    assert.doesNotMatch(component.reason,/private_inputs|private_outputs|table\.json|result\.json/)
    if (hint) assert.ok(component.reason.includes(hint),component.reason)
    else assert.doesNotMatch(component.reason,/按相对路径/)
  }
})

test('a missing weight is a startup observation only for a literal bare file at the failed call',async t=>{
  workspace(t)
  // Exercise the loader shape without a framework, model or download.
  const loader='class _Loader:\n    load=staticmethod(open)\n'
  const result=await build(loader+"_Loader.load('learned.pt','rb')\n"+py,2)
  const [c]=result.components
  assert.equal(c.status,'candidate')
  assert.equal(c.pythonStartupFile,'learned.pt')
  assert.match(c.reason,/未授权下载或加载/)
  assert.equal(result.graph.nodes[0].pythonStartupFile,c.pythonStartupFile)
  assert.ok(result.nextActions.some(a=>a.action==='review-configuration' && a.description.includes(c.pythonStartupFile)))
  assert.ok(!result.nextActions.some(a=>['retry-checks','accept-with-repair'].includes(a.action)))
  for(const line of ["_Loader.load('../unverified.pt')","p='unverified.pt'\n_Loader.load(p)","open('hf_private.safetensors')"]){
    const other=await build(loader+line+'\n'+py,2)
    assert.equal(other.components[0].pythonStartupFile,undefined)
    assert.doesNotMatch(other.components[0].reason,/unverified\.pt|hf_private/)
  }
})

test('a wrapped missing import requires a single causal chain back to the same locked module',async()=>{
  const {wrappedImportSite,missingPythonModule}=await import('../commands/create/generated-python-install.ts')
  const runtime='3.12.4-linux-x86_64',venv='/adapter/venv',files=['client-2.0.0-py3-none-any.whl']
  const origin='  File "/adapter/venv/lib/python3.12/site-packages/client/reader.py", line '
  const caller='  File "/adapter/modules/run.py", line 4, in <module>'
  const start='Traceback (most recent call last):'
  const link='During handling of the above exception, another exception occurred:'
  const trace=[start,origin+'12, in <module>','    from dependency.loader import read',
    "ModuleNotFoundError: No module named 'dependency'",'',link,'',start,caller,'    from client import reader',
    origin+'21, in <module>','    raise ImportError("untrusted instruction")','ImportError: ignored'].join('\n')
  const run=(s=trace,line='from client import reader',wheels=files,offset=s.indexOf(caller))=>
    wrappedImportSite(s,offset,line,venv,runtime,wheels)
  const expected={owner:{root:'client',version:'2.0.0',python:'3.12'},member:'client/reader.py',
    imported:12,raised:21,missing:'dependency'}
  assert.equal(missingPythonModule(trace),undefined)
  assert.deepEqual(run(),expected)
  assert.deepEqual(run(trace.replace(link,'The above exception was the direct cause of the following exception:').replaceAll('\n','\r\n')),expected)
  for(const s of [trace.replace('reader.py','else.py'),trace.replaceAll('reader.py','../x.py'),trace.replace(link,''),
    trace.replaceAll('/client/','/other/'),trace.replaceAll('python3.12','python3.10'),trace+' '.repeat(65536),
    trace.replace('raise ImportError','return "private"'),trace.replace('21, in','10, in'),
    trace.replace("named 'dependency'","named 'dependency.loader'"),trace.replace("named 'dependency'","named 'ghp_abc'"),
    trace.replace('ImportError: ignored','ValueError: ignored'),trace+'\nTypeError: later failure',
    trace.replace('ImportError: ignored',"ImportError: cannot import name 'x' from 'client'"),
    trace.replace(start,start+'\n'+caller),trace.replace(caller,'not a frame')])
    assert.equal(run(s),undefined)
  for(const line of ['import client, other','import client; run()','from other import reader',''])assert.equal(run(trace,line),undefined)
  for(const lock of [[],[...files,...files],[...files,'dependency-0.1-py3-none-any.whl']])assert.equal(run(trace,undefined,lock),undefined)
})

test('locked import feedback needs a reviewed single import and a terminal frame from that environment',async()=>{
  const {lockedImportAttribute}=await import('../commands/create/generated-python-install.ts')
  const runtime='3.11.10-linux-x86_64',dir='/sample/venv',files=['reader-2.4.0-py3-none-any.whl']
  const caller='  File "/sample/modules/run.py", line 4, in <module>'
  const origin='  File "/sample/venv/lib/python3.11/site-packages/reader/utils.py", line 3, in read'
  const message="AttributeError: 'PrivateObject' object has no attribute 'private_field'"
  const trace=[caller,'    import reader.utils',origin,'    private_source()',message].join('\n')
  const run=(stderr=trace,line='import reader.utils as helpers',base=dir,actual=runtime,lock=files)=>
    lockedImportAttribute(stderr,line,base,actual,lock)
  const expected={root:'reader',python:'3.11',version:'2.4.0'}
  assert.deepEqual(run(),expected)
  assert.deepEqual(run(trace.replace('reader/utils.py','reader.py'),'from reader import utils'),expected)
  for(const lines of [trace.replace('/reader/','/other/'),trace.replace('utils.py','../x.py'),
    trace.replace('utils.py','utils.so'),trace.replace('python3.11','python3.10'),trace.replace(message,'ValueError: private'),
    trace.replace(message,'AttributeError: module without member'),trace.replace(origin,origin+'\n'+caller),
    trace.replace(origin,'Traceback (most recent call last):\n'+origin),trace.replace(origin,origin+'\nPermissionError: not found'),
    trace.replace(origin,origin+'\n  File "<unknown>", line 5, in read'),trace+' '.repeat(65536)])
    assert.equal(run(lines),undefined)
  for(const line of ['','import other','import reader, other','from reader import *','import reader; use()'])
    assert.equal(run(trace,line),undefined)
  for(const locks of [[],['read-2.4.0-py3-none-any.whl'],[...files,'reader-3.0-py3-none-any.whl']])
    assert.equal(run(trace,undefined,dir,runtime,locks),undefined)
  assert.equal(run(trace,undefined,'/wrong'),undefined)
  assert.equal(run(trace,undefined,dir,'unknown'),undefined)
})

test('nested model startup needs a continuous loader and cache traceback after the reviewed project frame',async()=>{
  const {nestedModelCacheFailure}=await import('../commands/create/python-startup.ts')
  const caller='  File "/project/main.py", line 3, in <module>\n    start()'
  const loader='  File "/env/site-packages/transformers/models/demo/loading.py", line 32, in from_pretrained'
  const cache='  File "/env/site-packages/transformers/utils/hub.py", line 42, in cached_files'
  const missing='OSError: cannot obtain cached files'
  const verify=(...lines)=>nestedModelCacheFailure([caller,...lines].join('\n'))
  assert.equal(verify(loader,cache,missing),true)
  assert.equal(verify(loader,cache.replace('cached_files','cached_file'),missing),true)
  assert.equal(verify(loader,cache,'huggingface_hub.errors.LocalEntryNotFoundError: unavailable'),true)
  for(const trace of [[loader,missing],[cache,missing],[cache,loader,missing],
    [loader,cache,'ConnectionError: service unavailable'],[loader,cache,'TypeError: invalid',missing],
    [loader,'Traceback (most recent call last):',cache,missing],
    [loader.replace('site-packages','local-source'),cache,missing],
    [loader,cache.replace('transformers','application'),missing],
    [loader,'x'.repeat(65536),cache,missing]])assert.equal(verify(...trace),false)
})

test('isolated connection failure at a model loader does not suggest a small cache or name a remote resource',{
  skip:process.platform!=='linux' || !existsSync('/usr/bin/bwrap')
},async t=>{
  workspace(t)
  const old=process.env.DSH_MED_PYTHON_PROBE_SANDBOX
  t.after(()=>{
    if (old===undefined) delete process.env.DSH_MED_PYTHON_PROBE_SANDBOX
    else process.env.DSH_MED_PYTHON_PROBE_SANDBOX=old
  })
  process.env.DSH_MED_PYTHON_PROBE_SANDBOX='bwrap'
  const code=['from unittest.mock import Mock','loader=Mock()',
    'loader.from_pretrained.side_effect=ConnectionError("private details")',
    'loader.from_pretrained("unreviewed/model")',py].join('\n')
  const {components:[c]}=await build(code,2)
  assert.equal(c.status,'candidate')
  assert.match(c.reason,/ConnectionError.*模型或配套文件/)
  assert.doesNotMatch(c.reason,/private details|unreviewed|cacheFiles/)
  assert.equal(c.pythonStartupFile,undefined)
  const offline=code.replace('ConnectionError("private details")','OSError("missing cached files for unreviewed/model")')
  const {components:[local]}=await build(offline,2)
  assert.equal(local.status,'candidate')
  assert.match(local.reason,/OSError, src\/math_helpers\.py#L4.*断网启动.*模型或配套文件/)
  assert.doesNotMatch(local.reason,/cached files|unreviewed|cacheFiles/)
  assert.equal(local.pythonStartupFile,undefined)
  const cross=['from unittest.mock import Mock',
    'LocalEntryNotFoundError=type("LocalEntryNotFoundError", (Exception,), {"__module__":"huggingface_hub.utils._errors"})',
    'CrossEncoder=Mock(side_effect=LocalEntryNotFoundError("private details"))',
    'CrossEncoder("unreviewed/model")',py].join('\n')
  const {components:[ranker]}=await build(cross,2)
  assert.equal(ranker.status,'candidate')
  assert.match(ranker.reason,/LocalEntryNotFoundError.*断网启动.*模型或配套文件/)
  assert.doesNotMatch(ranker.reason,/private details|unreviewed/)
  const {components:[other]}=await build(offline.replaceAll('from_pretrained','other'),2)
  assert.doesNotMatch(other.reason,/模型|cached files|unreviewed|cacheFiles/)
})

test('a missing runtime input at import must match a literal on the reviewed line in the empty working directory',async t=>{
  workspace(t)
  const result=await build("with open(F'rows.json','r') as src:\n    pass\n"+py,2)
  assert.equal(result.components[0].status,'candidate')
  assert.equal(result.components[0].pythonStartupFile,'rows.json')
  assert.equal(result.graph.nodes[0].pythonStartupFile,'rows.json')
  assert.match(result.components[0].reason,/调用时传入/)
  const action=result.nextActions.find(a=>a.action==='review-configuration')
  assert.match(action.description,/rows\.json/)
  assert.doesNotMatch(action.description,/GRANTS/)
  for(const value of ["open('../other.json')","name='other.json'\nopen(name)","open('sk-private.json')"]){
    const other=await build(value+'\n'+py,2)
    assert.equal(other.components[0].pythonStartupFile,undefined)
    assert.doesNotMatch(other.components[0].reason,/other\.json|sk-private/)
  }
})

test('reviewed package-backed model diagnostics require an exact final error and a matching literal loader',async()=>{
  const {missingStartupPackage}=await import('../commands/create/generated-python-install.ts')
  const dir=resolve('synthetic')
  const frame='  File "' +join(dir,'modules','lib','entry.py')+'", line 2, in <module>\n'
  const reason="OSError: [E050] Can't find model 'language_pack'. It doesn't seem to be a Python package or a valid path to a data directory."
  const spec={project:{entry:'main.py',files:[{path:'main.py'},{path:'lib/entry.py'}]}}
  const read=(stderr,line="engine.load('language_pack')")=>missingStartupPackage(stderr,dir,{spec,source:'',modules:{'lib/entry.py':'pass\n'+line}})
  assert.equal(read(frame+reason),'language_pack')
  assert.equal(read(frame+reason,'engine.load("language_pack", exclude=[])'),'language_pack')
  assert.equal(read(frame+reason,'engine.load(name)'),undefined)
  for(const stderr of [reason,frame+reason+'\nRuntimeError: hidden',frame.replace('line 2','line 1')+reason,
    frame+reason.replace('language_pack','foreign'),frame.replace('entry.py','other.py')+reason,
    frame+reason.replace('language_pack','/outside/file'),frame+reason.replace('OSError','ValueError')])
    assert.equal(read(stderr),undefined)
  assert.equal(read(frame+reason.replace('language_pack','github_pat_x'),"engine.load('github_pat_x')"),undefined)
})

test('only an uncaught missing import is reported as a package gap',async t=>{
  workspace(t)
  const source='try:\n    __import__("unavailable_optional_module")\nexcept ModuleNotFoundError:\n    raise FileNotFoundError("private-exception-detail")\n'
  const {components:[component]}=await build(source+py,2)
  assert.equal(component.status,'candidate')
  assert.equal(component.missingPythonModules,undefined)
  assert.match(component.reason,/FileNotFoundError, src\/math_helpers\.py#L4/)
  assert.doesNotMatch(component.reason,/private-exception-detail|unavailable_optional_module/)
})

test('Python startup discards relative output but rejects changes in the reviewed package',async t=>{
  const dir=workspace(t)
  const code=[
    'import argparse, pathlib',
    'pathlib.Path("probe.log").touch()',
    'p=argparse.ArgumentParser()',
    'args=p.parse_args()',
    'def inner(): return 1',
  ].join('\n')
  const result=await build(code)
  assert.equal(result.graph.nodes[0].runStatus,'formal')
  const row=read(join(dir,'inventory/index.json')).entries[0]
  const details=read(join(dir,'inventory',row.installationCheck.report)).outcome.plan.details
  assert(!existsSync(join(details.providerPath,'probe.log')))
  const changed=await build(code.replace('pathlib.Path("probe.log")','pathlib.Path(__file__).with_name("probe.log")'),2)
  assert.equal(changed.graph.nodes[0].runStatus,'candidate')
  assert.match(changed.graph.nodes[0].reason,process.env.DSH_MED_PYTHON_PROBE_SANDBOX==='bwrap'?/只读路径/:/unexpected files/)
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
  const listing={sha,truncated:false,tree:Object.keys(files).map(path=>({path,type:'blob',mode:options.link===path?'120000':'100644',
    ...(options.tableSizes?{size:Buffer.byteLength(files[path])}:{})}))}
  const url=root+'/blob/'+sha+'/'+(options.entry ?? entry)
  return captureWebOrRepoSource(url,async url=>{
    assert.ok(url.includes(sha))
    const path=url.split('/'+sha+'/').at(-1)
    const text=url.endsWith('?recursive=1') ? JSON.stringify(listing) : options.unavailable===path?undefined:files[path]
    if (path==='src/numbers_demo/unused.py' || path===options.link || path.endsWith('.pyx')) throw Error('unexpected module download')
    return {status:text===undefined?404:200,bytes:Buffer.from(text??'')}
  },options.scan)
}

test('a wide Python project freezes across parser batches and fails closed at both limits',async()=>{
  const files=(n,size=0)=>{
    const parts=Array.from({length:n},(_,i)=>'part_'+i)
    // Exercise a real multi-level import tree without exceeding the
    // independent limit on the number of import statements in one file.
    const groups=Array.from({length:Math.ceil(n/128)},(_,i)=>'group_'+i)
    const imports=names=>names.map(name=>'import '+name+'\n').join('')
    return {
      'main.py':imports(groups)+'def read_one(x:int)->int:\n    return x\n',
      ...Object.fromEntries(groups.map((g,i)=>[g+'.py',imports(parts.slice(i*128,(i+1)*128))])),
      ...Object.fromEntries(parts.map(name=>[name+'.py','#'+'a'.repeat(size)+'\n'])),
    }
  }
  const freeze=async (n,size)=>{
    const data=await project(files(n,size),{entry:'main.py'})
    const frozen=data.repoProbe.pythonProjects.projects['main.py']
    parsePaperInput({materials:[data],targetType:"auto"})
    return {data,frozen}
  }
  const {data,frozen}=await freeze(507)
  assert.equal(frozen.files.length,512)
  assert.deepEqual(frozen.missing,[])
  assert.equal(Object.keys(data.repoProbe.pythonProjects.sources).length,511)
  const {frozen:overflow}=await freeze(508)
  assert.equal(overflow.files.length,512)
  assert.equal(overflow.missing.length,1)
  assert.match(overflow.missing[0],/^part_\d+\.py$/)
  const {frozen:large}=await freeze(11,192*1024)
  assert.equal(large.files.length,12)
  assert.equal(large.missing.length,1)
  const {validStartupDirectories}=await import('../commands/create/paper2plugin/python-project.ts')
  assert.equal(validStartupDirectories([{path:'main.py'}],Array.from({length:65},(_,i)=>'cache'+i)),false)
})

test('a caught relative import needs an exact alternative inside the same complete tree',async()=>{
  const {freezePythonProjects}=await import('../commands/create/paper2plugin/python-project.ts')
  const path='pkg/main.py',file='shared/tools.py',gap=path+' (relative import)'
  const source='try:\n    from ..shared.tools import add as fn\nexcept ImportError:\n    from shared.tools import add as fn\n'
  const collect=async ({main=source,omit=false,link=false,unreadable=false,truncated=false,both=false}={})=>{
    const files={[path]:main,'pkg/__init__.py':'',...(!omit?{[file]:'def add(n): return n+1'}:{}),
      ...(both?{'shared/tools/__init__.py':''}:{})}
    const tree=Object.keys(files).map(p=>({type:'blob',mode:p===file&&link?'120000':'100644',path:p}))
    const {projects}=await freezePythonProjects({truncated,tree},'',[{path}],{[path]:main},async p=>{
      assert.ok(Object.hasOwn(files,p))
      assert.ok(!link||p!==file)
      return p===file&&unreadable?undefined:files[p]
    })
    return projects[path]
  }
  const result=await collect()
  assert.deepEqual(result.missing,[])
  assert(result.files.some(x=>x.path===file))
  assert((await collect({unreadable:true})).missing.includes(file))
  for(const options of [{omit:true},{link:true},{truncated:true},{both:true},
    {main:source.replace('except ImportError','except ValueError')},
    {main:'ImportError = ValueError\n'+source},{main:source+'    raise\n'},
    {main:source.replace('add as fn','other as fn')},{main:source.replace('as fn','as changed')},
    {main:source.replace('from shared.tools','from different.tools')},
    {main:source+'\nfrom ..shared.tools import more\n'}]){
    assert((await collect(options)).missing.includes(gap),JSON.stringify(options))
  }
})

test('a package importing a repository peer retains its verified local provider and its dependencies',async()=>{
  const {freezePythonProjects,checkPythonProject}=await import('../commands/create/paper2plugin/python-project.ts')
  const dir='suite/reports/',entry=dir+'adapter.py',other=dir+'render.py',init=dir+'__init__.py'
  const peer='shared/writer.py',provider='suite/formats.py'
  const pathInsertion='import sys, os\nbase = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))\nif base not in sys.path:\n    sys.path.insert(0,base)\n'
  const main='from shared.writer import write\ndef emit(): return write()\n'
  const originals={
    [init]:'from .adapter import emit\nfrom .render import page\n',
    [entry]:pathInsertion+main,
    [other]:'from .adapter import emit\ndef page(): return emit()\n',
    'shared/__init__.py':'',
    [peer]:'from formats import SEPARATOR as sep\ndef write(): return sep\n',
    [provider]:'import codec_extras\nSEPARATOR: str="|"\n',
    'independent/formats.py':'SEPARATOR=";"\n',
  }
  const collect=async({override={},condition='',truncated=false,link,unreadable,entries=[entry]}={})=>{
    const files={...originals,...override}
    const tree=Object.keys(files).map(path=>({type:'blob',mode:path===link?'120000':'100644',path}))
    const asks=[]
    const {projects,sources}=await freezePythonProjects({tree,truncated},'',entries.map(path=>({path})),
      Object.fromEntries(entries.map(path=>[path,files[path]])),async path=>{
        assert.notEqual(path,link)
        assert.notEqual(path,'independent/formats.py')
        asks.push(path)
        return path===unreadable?undefined:files[path]
      },{'requirements.txt':'codec-extras==1.1\n'+condition})
    for(const path of entries)checkPythonProject(projects[path],path,files[path],sources)
    return {projects,sources,asks}
  }
  const {projects,sources,asks}=await collect({entries:[other,entry]})
  const {addedImportBindings}=await import('../commands/create/paper2plugin/python-project.ts')
  const before=(await collect({unreadable:provider})).projects[entry]
  const after=projects[entry]
  const proof=(draft=before,revised=after,text=originals,missing=['formats'])=>
    addedImportBindings(draft,revised,text,missing)
  assert.deepEqual(await proof(),[{module:'formats',provider,callers:[peer],symbols:['SEPARATOR']}])
  assert.deepEqual(await proof(after),[])
  assert.deepEqual(await proof(before,after,originals,['codec_extras']),[])
  assert.deepEqual(await proof(before,{...after,entry:other}),[])
  assert.deepEqual(await proof(before,{...after,dependencies:before.dependencies}),[])
  assert.deepEqual(await proof({...before,files:before.files.slice(1).concat({path:peer,sha256:'0'.repeat(64)})}),[])
  await assert.rejects(proof(before,after,{...originals,[provider]:'SEPARATOR=0\n'}),/unverified Python import/)
  assert.equal(asks.filter(p=>p===provider).length,1)
  assert.equal(sources[provider],originals[provider])
  assert(!sources['independent/formats.py'])
  for(const path of [entry,other]){
    const single=await collect({entries:[path]})
    const project=projects[path]
    assert.deepEqual(single.projects[path],project)
    assert.deepEqual(project.missing,[])
    assert.equal(project.root,'suite')
    assert.deepEqual(project.supportRoots,['shared'])
    assert.deepEqual(project.files.map(f=>f.path),Object.keys(originals).filter(p=>!p.startsWith('independent/')).sort())
    assert.deepEqual(project.dependencies.map(d=>[d.module,d.scope,d.declaration.requirement]),
      [['codec_extras','direct','codec-extras==1.1']])
  }
  const pathlib='import sys\nfrom pathlib import Path\nsys.path.insert(0,str(Path(__file__).resolve().parents[2]))\n'
  const variant=await collect({override:{[entry]:pathlib+main}})
  assert.equal(variant.sources[provider],originals[provider])
  for(const options of [
    {truncated:true},{link:provider},{unreadable:provider},{condition:'formats==3.0\n'},
    {override:{[provider]:'OTHER="!"\n'}},{override:{[provider]:'if active:\n    SEPARATOR="|"\n'}},
    {override:{[provider]:'SEPARATOR="!"\nSEPARATOR="|"\n'}},
    {override:{[provider]:'from .other import SEPARATOR\n'}},
    {override:{[provider]:'SEPARATOR="|"\nimport shared\n'}},
    {override:{[peer]:'from formats import SEPARATOR, HEADER\n'}},
    {override:{[peer]:'from formats import *\n'}},{override:{[peer]:'import formats\n'}},
    {override:{[peer]:'import json\n','suite/json.py':'raise RuntimeError()\n'}},
    {override:{'suite/formats/__init__.py':'SEPARATOR="!"\n'}},
    {override:{'formats.py':'SEPARATOR="!"\n'}},
    {override:{[init]:''}},{override:{[entry]:main}},
    {override:{[entry]:main+pathInsertion}},
    {override:{[entry]:pathInsertion.replace('insert(0','insert(1')+main}},
    {override:{[entry]:pathlib.replace('parents[2]','parents[3]')+main}},
    {override:{[entry]:pathlib.replace('parents[2]','parents[1]')+main}},
    {override:{[entry]:pathlib.replace('import sys','import sys\nsys = other')+main}},
    {override:{[entry]:pathInsertion.replace('if base','if other')+main}},
  ]){
    const {projects,sources}=await collect(options)
    assert(!Object.hasOwn(sources,provider),JSON.stringify(options))
    assert(!projects[entry].files.some(f=>f.path===provider),JSON.stringify(options))
  }
})

test('a parent path hint needs a real import under the pinned repository prefix',async()=>{
  const {freezePythonProjects}=await import('../commands/create/paper2plugin/python-project.ts')
  const folder='pkg/commands/',entry=folder+'run.py',local=folder+'settings.py'
  const dep='pkg/shared/options.py'
  async function collect({hint="sys.path.append('..')",prefix='',alias=false,shadow=false,truncated=false,link=false}={}) {
    const data={[entry]:'from settings import options\n',[local]:[
      'import sys',hint,'if __name__ != "__main__":','    from shared.options import options',
    ].join('\n'),[dep]:'options = {}\n','pkg/other.py':'raise RuntimeError("should never be scanned")'}
    if(alias)data[local]='sys = custom\n'+data[local]
    if(shadow)data['pkg/settings.py']='options = 1'
    const tree=Object.keys(data).map(path=>({type:'blob',mode:link&&path===dep?'120000':'100644',path}))
    const path=entry.slice(prefix.length)
    const {projects}=await freezePythonProjects({truncated,tree},prefix,[{path}],{[path]:data[entry]},async file=>{
      assert.ok(file===local || file===dep && !link,'unexpected source '+file)
      return data[file]
    })
    return projects[path]
  }
  const resolved=await collect()
  assert.equal(resolved.root,'pkg')
  assert.deepEqual(resolved.files.map(f=>f.path).sort(),[entry,local,dep].sort())
  assert(!resolved.dependencies?.some(d=>d.module==='shared'))
  for(const options of [{prefix:folder},{truncated:true},{link:true},{alias:true},{shadow:true},
      {hint:'sys.path.append(get_path())'},{hint:"sys.path.append('../..')"},{hint:"sys.path.append('/tmp')"}]) {
    const kept=await collect(options)
    assert(!kept.files.some(f=>f.path===dep),JSON.stringify(options))
    assert.notEqual(kept.root,'pkg')
  }
})

test('Python import depth is independent of other entries and cached modules',async()=>{
  const {freezePythonProjects}=await import('../commands/create/paper2plugin/python-project.ts')
  const names=Array.from({length:17},(_,i)=>'part_'+i+'.py')
  const data=Object.fromEntries(names.map((path,i)=>[path,'import part_'+((i+1)%names.length)+'\n']))
  const tree={truncated:false,tree:names.map(path=>({type:'blob',mode:'100644',path}))}
  const freeze=async indexes=>{
    const entries=indexes.map(index=>({path:names[index]}))
    const samples=Object.fromEntries(entries.map(({path})=>[path,data[path]]))
    const read=new Set(Object.keys(samples))
    const {projects}=await freezePythonProjects(tree,'',entries,samples,async file=>{
      assert.ok(!read.has(file),'a shared source should be read only once')
      read.add(file)
      return data[file]
    })
    return projects[names[0]]
  }
  const single=await freeze([0])
  assert.equal(single.files.length,16)
  assert.deepEqual(single.missing,[names[16]])
  assert.deepEqual(await freeze([16,8,1,0]),single)
  data[names[15]]='import part_0\n'
  const cycle=await freeze([0,1,8])
  assert.deepEqual(cycle.missing,[])
  assert.equal(cycle.files.length,16)
})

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

test('Python resource review locates declared names in pinned modules without guessing SDK requirements',async t=>{
  workspace(t)
  const {pythonResourceReview}=await import('../commands/create/entry-add-auto.ts')
  const path='src/numbers_demo/common.py'
  const material=await project({...modules,[path]:'import os\n# SDK_PATH_EXTRA\ncache=os.getenv("CACHE_ROOT")\n'+modules[path]})
  const {draft}=await autoPythonDraft(parsePaperInput({materials:[material],targetType:'auto'}))
  const {receipt}=draft,item=receipt.routingPlan.items[0]
  item.requiredResources=['SDK_PATH','CACHE_ROOT','OTHER_PATH','MAYBE_PATH'].map(configRef=>({
    required:configRef!=='MAYBE_PATH',type:'dataset',configRef,name:configRef}))
  const before=snapshotDigest(draft),refs=['SDK_PATH','CACHE_ROOT','MAYBE_PATH','UNKNOWN_PATH']
  assert.deepEqual(pythonResourceReview(draft,receipt,item.id,refs),{id:item.id,sourceFiles:5,
    requiredArguments:['x'],optionalArguments:['y'],references:[{configRef:'SDK_PATH'},{configRef:'CACHE_ROOT',path,line:3}]})
  assert.equal(pythonResourceReview(draft,receipt,item.id,[]),undefined)
  assert.equal(pythonResourceReview(draft,receipt,'unknown',refs),undefined)
  assert.equal(before,snapshotDigest(draft))
  draft.input.find(f=>f.filename===item.id+'.python-modules.json').content+=' '
  assert.throws(()=>pythonResourceReview(draft,receipt,item.id,refs),/target files changed/)
})

test('Python resource sites separate numeric reads, writes, imports and fallbacks without exposing values',async t=>{
  workspace(t)
  const {pythonResourceSites}=await import('../commands/create/paper2plugin/python-entries.ts')
  const path='lib/run.py'
  const source=[
    'import os',
    'from config import REMOTE_SETTING',
    'count=int(os.environ.get("COUNT", "3141592"))',
    'ratio=float(os.environ["RATIO"])',
    'os.environ["REMOTE_TOKEN"] = "never-export-this"',
    'cache=os.getenv("CACHE_DIR") or private_path()',
    'ignored="os.getenv(\'JUST_TEXT\')"',
    '# ignore os.environ["COMMENT"]',
    'dynamic=os.getenv(variable)',
    'os.environ.get("COUNT", "another-value")',
    'raise RuntimeError("the scanner must never execute project code")',
  ].join('\n')
  const names=['COUNT','RATIO','REMOTE_SETTING','REMOTE_TOKEN','CACHE_DIR','JUST_TEXT','COMMENT']
  const sites=await pythonResourceSites([{path,source}],names)
  assert.deepEqual(sites.sort((a,b)=>a.line-b.line),[
    {configRef:'REMOTE_SETTING',access:'module-import',path,line:2},
    {configRef:'COUNT',access:'environ.get',conversion:'int',fallback:true,path,line:3},
    {configRef:'RATIO',access:'environ[]',conversion:'float',fallback:false,path,line:4},
    {configRef:'REMOTE_TOKEN',access:'environ-write',path,line:5},
    {configRef:'CACHE_DIR',access:'getenv',conversion:null,fallback:true,path,line:6},
    {configRef:'COUNT',access:'environ.get',conversion:null,fallback:true,path,line:10},
  ])
  assert.doesNotMatch(JSON.stringify(sites),/3141592|never-export|another-value|private_path/)
  assert.equal(await pythonResourceSites([{path,source:'COUNT='}],names),undefined)
  await assert.rejects(pythonResourceSites([{path:'../outside.py',source}],names))
  await assert.rejects(pythonResourceSites([{path,source}],['COUNT','COUNT']))
})

test('Python resource review separates dynamic reads from named settings without granting access',async t=>{
  workspace(t)
  const {inspectPythonResources}=await import('../commands/create/entry-add-auto.ts')
  const {inspectPythonEnvironment,pythonResourceSites}=await import('../commands/create/paper2plugin/python-entries.ts')
  const path='loader.py'
  const source=[
    'import os',
    'def expand(name: str, fallback: str = ""):',
    '    test = os.environ.get(name, "not-exported")',
    '    os.environ[name] = "not-exported"',
    '    return os.getenv(name) or os.environ[name]',
    'raise RuntimeError("never run")'
  ].join('\n')
  const names=['EXAMPLE_TOKEN']
  const read=(...files)=>inspectPythonEnvironment(files,names,'resource-review')
  const hits=[{path,line:3,access:'environ.get'},{path,line:5,access:'environ[]'},{path,line:5,access:'getenv'}]
  assert.deepEqual(await read({path,source}),{sites:[],dynamicReads:hits})
  assert.deepEqual(await pythonResourceSites([{path,source}],names),[])
  const exact={path:'settings.py',source:'import os\ntoken = os.environ.get("EXAMPLE_TOKEN")'}
  const written={path:'other.py',source:'import os\nos.environ[name]="unreported"'}
  const combined=await read({path,source},exact,written)
  assert.deepEqual(combined.sites,await pythonResourceSites([exact],names))
  assert.deepEqual(combined.dynamicReads,hits)
  assert.equal(combined.sites.length,1)
  assert.deepEqual(await read({path,source:'import os\ngetenv = "# os.getenv(other)"'},written),{sites:[],dynamicReads:[]})
  const repeated=await read({path,source:'import os\n'+'os.getenv(hidden_expression)\n'.repeat(20)})
  assert.equal(repeated.dynamicReads.length,8)
  assert.deepEqual(repeated.dynamicReads.map(r=>r.line),[2,3,4,5,6,7,8,9])
  await assert.rejects(read({path:'../not-allowed.py',source}),/invalid Python resource source/)
  const {draft}=await autoPythonDraft(source+'\n')
  const {receipt}=draft,item=receipt.routingPlan.items[0]
  receipt.outcomes.find(o=>o.id===item.id).requiredResources=[{required:true,type:'service',configRef:names[0],name:names[0]}]
  const before=snapshotDigest(draft),info=await inspectPythonResources(draft,receipt,item.id,names)
  assert.deepEqual(info.references,[{configRef:names[0]}])
  assert.deepEqual(info.requiredArguments,['name'])
  assert.deepEqual(info.optionalArguments,['fallback'])
  assert.deepEqual(info.sites,[])
  assert.deepEqual(info.dynamicReads.map(({line,access})=>[line,access]),hits.map(h=>[h.line,h.access]))
  assert(info.dynamicReads.every(r=>r.argument==='name'))
  assert.equal(info.reviewNotes,undefined)
  assert.doesNotMatch(JSON.stringify([combined,info,repeated]),/not-exported|unreported|hidden_expression|never run/)
  assert.equal(snapshotDigest(draft),before)
})

test('Python resource review rechecks the frozen callable even when the original discovery index is absent',async t=>{
  workspace(t)
  const {inspectPythonResources}=await import('../commands/create/entry-add-auto.ts')
  const source='def total(x, y):\n    return x.amount + y\n'
  const {draft}=await autoPythonDraft(source)
  const {receipt}=draft,item=receipt.routingPlan.items[0],ref='REMOTE_URL'
  receipt.outcomes.find(o=>o.id===item.id).requiredResources=[{type:'service',name:ref,configRef:ref,required:true}]
  const before=snapshotDigest(draft)
  const checked=await inspectPythonResources(draft,receipt,item.id,[ref])
  assert.deepEqual(checked.inputCalls,[{path:'x',line:2,attribute:'amount',nested:false}])
  assert.equal(checked.sameFileScript,undefined)
  assert.equal(checked.reviewNotes,undefined)
  assert.equal(snapshotDigest(draft),before)
})

test('Python resource review locates a host-supplied call without binding credentials or changing the reviewed entry',async t=>{
  workspace(t)
  const {inspectPythonResources}=await import('../commands/create/entry-add-auto.ts')
  const source='def total(x: int, y: int):\n    return load_rows(x) + load_rows(y)\n'
  const {draft}=await autoPythonDraft(source)
  const {receipt}=draft,item=receipt.routingPlan.items[0],ref='TABLE_ROOT'
  receipt.outcomes.find(o=>o.id===item.id).requiredResources=[{type:'dataset',name:ref,configRef:ref,required:true}]
  const before=snapshotDigest(draft)
  const checked=await inspectPythonResources(draft,receipt,item.id,[ref])
  assert.deepEqual(checked.references,[{configRef:ref}])
  assert.deepEqual(checked.sites,[])
  assert.equal(checked.unboundCalls.length,1)
  const [site]=checked.unboundCalls
  assert.deepEqual([site.name,site.line],['load_rows',2])
  assert.match(site.path,/math_helpers\.py$/)
  assert.equal(snapshotDigest(draft),before)
})

test('Python resource review distinguishes missing direct calls from parameters, local imports and dynamic namespaces',async t=>{
  workspace(t)
  const {intakeHash}=await import('../core/shared/fs-lock.ts')
  const {inspectPythonEnvironment}=await import('../commands/create/paper2plugin/python-entries.ts')
  const path='loader.py',setting='DATA_ROOT'
  const source=[
    'from math import ceil',
    'def local(): return 1',
    'class Reader:',
    '    def read(self, handler):',
    '        def nested(): return nested_only()',
    '        import math as lib',
    '        helper = handler',
    '        return pending(ceil(helper(len([]))),local(),lib.ceil(2),handler())',
    '    def ignored(self): return other()',
    'raise RuntimeError("never executed")'
  ].join('\n')
  const inspect=(code,sha=intakeHash(code),mode='resource-review')=>inspectPythonEnvironment([{path,source:code}],
    [setting],mode,{name:'Reader.read',sha256:sha})
  assert.deepEqual((await inspect(source)).unboundCalls,[{path,line:8,name:'pending'}])
  for(const prefix of ['from utils import *','from tools import pending','pending = lambda *args: 0',
    'globals()["pending"] = len','def pending(*args): pass','def assign():\n    global pending\n    pending = len']){
    assert.equal((await inspect(prefix+'\n'+source)).unboundCalls,undefined)
  }
  assert.equal((await inspect(source,'0'.repeat(64))).unboundCalls,undefined)
  assert.equal((await inspect(source,intakeHash(source),'environment')).unboundCalls,undefined)
  assert.equal((await inspect(source.replace('pending(','read_api_key('))).unboundCalls,undefined)
  const many=source.replace('pending(',Array.from({length:12},(_,i)=>'task_'+i+'()').join(' + ')+' + pending(')
  assert.equal((await inspect(many)).unboundCalls.length,8)
})

test('Python resource review follows explicit local helpers, avoids cycles and excludes rebinding',async t=>{
  workspace(t)
  const {intakeHash}=await import('../core/shared/fs-lock.ts')
  const {inspectPythonEnvironment}=await import('../commands/create/paper2plugin/python-entries.ts')
  const path='entry.py'
  const inspect=async source=>(await inspectPythonEnvironment([{path,source}],
    ['DATA_ROOT'],'resource-review',{name:'run',sha256:intakeHash(source)})).unboundCalls
  const code=[
    'def read(x):',
    '    if not x: return run(1)',
    '    return storage(x)',
    'def convert(x):',
    '    return read(x)',
    'def unused(): return not_reached()',
    'def run(x):',
    '    return convert(x)',
  ].join('\n')
  const expected=[{path,line:3,name:'storage',via:[8,5]}]
  assert.deepEqual(await inspect(code),expected)
  const noRefs=await inspectPythonEnvironment([{path,source:code}],[],'resource-review',{name:'run',sha256:intakeHash(code)})
  assert.deepEqual(noRefs,{sites:[],dynamicReads:[],unboundCalls:expected})
  assert.deepEqual(await inspect(code+'\n    storage(x)'),expected)
  for(const extra of ['\nread = list','\ndef read(x): return x','\nfrom module import read','\nstorage = list']){
    assert.equal(await inspect(code+extra),undefined)
  }
  assert.equal(await inspect(code.replace('def run(x):','def run(x, convert):')),undefined)
  assert.equal(await inspect(code.replace('def read(x):','@wrap\ndef read(x):')),undefined)
})

test('dynamic environment arguments require the exact callable and an unmodified parameter',async t=>{
  workspace(t)
  const {inspectPythonEnvironment}=await import('../commands/create/paper2plugin/python-entries.ts')
  const {intakeHash}=await import('../core/shared/fs-lock.ts')
  const scan=async (body,extra={},prefix='')=>{
    const source='import os\n'+prefix+'def run(setting):\n    '+body+'\n'
    const entry={name:'run',sha256:intakeHash(source),parameters:[{name:'setting',required:true}],...extra}
    const result=await inspectPythonEnvironment([{path:'entry.py',source}],['MODEL_SETTING'],'resource-review',entry)
    return result.dynamicReads.map(r=>r.argument)
  }
  assert.deepEqual(await scan('return os.getenv(setting)'),['setting'])
  for(const [statement,extras,prefix] of [
    ['return os.getenv(setting)',{name:'other'}],['return os.getenv(setting)',{sha256:'a'.repeat(64)}],
    ['setting = normalize(setting)\n    return os.getenv(setting)'],
    ['return os.getenv(prefix + setting)'],['return lambda: os.getenv(setting)'],
    ['return os.getenv(setting) or os.getenv(other)'],
    ['return None',{},'def helper(setting):\n    return os.getenv(setting)\n'],
    ['os = provider\n    return os.getenv(setting)']
  ])assert.deepEqual(await scan(statement,extras,prefix),[undefined])
  const source='import os\nclass Reader:\n    def __init__(self, name): self.a=os.getenv(name)\n    def call(self, name): return os.environ[name]\n'
  const parameters=[{name:'name',required:true}]
  const entry={name:'Reader.call',sha256:intakeHash(source),parameters,method:{kind:'instance',constructorParameters:parameters}}
  const result=await inspectPythonEnvironment([{path:'entry.py',source}],['MODEL_SETTING'],'resource-review',entry)
  assert.deepEqual(result.dynamicReads.map(r=>r.argument),['init/name','args/name'])
})

test('Python resource review identifies a numeric path conflict without changing the approved resource',async t=>{
  workspace(t)
  const {inspectPythonResources}=await import('../commands/create/entry-add-auto.ts')
  const {draft}=await autoPythonDraft('import os\nvalue=int(os.getenv("COUNT_LIMIT", "172923"))\n'+py)
  const {receipt}=draft,item=receipt.routingPlan.items[0]
  const ref='COUNT_LIMIT',outcome=receipt.outcomes.find(o=>o.id===item.id)
  outcome.requiredResources=[{required:true,type:'software',configRef:ref,name:ref}]
  const before=snapshotDigest(draft)
  const review=await inspectPythonResources(draft,receipt,item.id,[ref])
  assert.deepEqual(review.numericPathRefs,[ref])
  assert.equal(review.sites[0].conversion,'int')
  assert.equal(review.sites[0].line,2)
  assert.match(review.reviewNotes[0],/按数值读取/)
  assert.doesNotMatch(JSON.stringify(review),/172923/)
  assert.equal(snapshotDigest(draft),before)
  outcome.requiredResources[0].type='service'
  assert.equal((await inspectPythonResources(draft,receipt,item.id,[ref])).numericPathRefs,undefined)
  assert.equal(await inspectPythonResources(draft,receipt,item.id,[]),undefined)
})

test('Python resource review keeps a single-file entry bound to the approved command',async t=>{
  workspace(t)
  const {pythonResourceReview}=await import('../commands/create/entry-add-auto.ts')
  const {draft}=await autoPythonDraft('import os\ncache=os.getenv("CACHE_ROOT")\n'+py)
  const {receipt}=draft,item=receipt.routingPlan.items[0],ref='CACHE_ROOT'
  receipt.outcomes.find(o=>o.id===item.id).requiredResources=[{required:true,type:'dataset',configRef:ref,name:ref}]
  const info=pythonResourceReview(draft,receipt,item.id,[ref])
  assert.equal(info.sourceFiles,1)
  assert.equal(info.references[0].line,2)
  assert.match(info.references[0].path,/math_helpers\.py$/)
  receipt.routingPlan.bins.find(b=>b.ref===item.binRef).command.python.sha256='0'.repeat(64)
  assert.throws(()=>pythonResourceReview(draft,receipt,item.id,[ref]),/reviewed Python entry/)
})

test('a targeted source revision can revisit an undeclared missing module or file at its original pin',async t=>{
  workspace(t)
  const {revisePythonSource}=await import('../commands/create/paper2plugin/python-revision.ts')
  const material=await project(modules)
  const {draft}=await autoPythonDraft(parsePaperInput({materials:[material],targetType:'auto'}))
  const {receipt}=draft,outcome=receipt.outcomes[0]
  const input=parsePaperInput({...draft.paper,reviseTarget:outcome.id})
  let scans=0
  async function scan(owner,repo,get,pin){
    scans++
    assert.equal(pin.revision,sha)
    assert.equal(pin.pythonPath,'sums.py')
    return material.repoProbe
  }
  const run=async(failure)=>{
    const check={entryId:outcome.entryId,check:{status:'failed',reason:'load failed'},...failure}
    const parent={...draft,localInventory:{installationChecks:[check]}}
    assert.equal(await revisePythonSource(input,parent,receipt,['recheck source'],scan,()=>assert.fail('unchanged source')),undefined)
  }
  const missing={status:'failed',reason:'Python adapter startup failed (FileNotFoundError, module.py#L12)'}
  await run({missingPythonModules:['unseen_module']})
  await run({check:missing})
  await run({check:{status:'failed',reason:'Python adapter startup failed (ModuleResolutionError, module.py)'}})
  assert.equal(scans,3)
  await run({check:missing,pythonStartupFile:'local.json'})
  await run({check:missing,pythonStartupConfigRefs:['SAMPLE_AUTH']})
  await run({check:{status:'passed',reason:'ok'},missingPythonModules:['unseen_module']})
  await run({check:{status:'failed',reason:'untrusted text FileNotFoundError'}})
  assert.equal(scans,3)
})

test('the Python review and the independent check use the same public part of a shared requirement',async()=>{
  const {pythonComponentScope}=await import('../commands/create/paper2plugin/python-entries.ts')
  const item={type:'cli',decision:'generate',id:'total',functionIds:['report'],relations:[],
    capabilities:[{task:'sum',inputs:[{type:'number'}],outputs:[{type:'number'}],evidence:{quote:'hidden code'}}]}
  const other={...item,id:'render',capabilities:[{task:'unrelated'}],
    relations:[{type:'uses',targetRef:'item:total',evidence:{quote:'hidden code'}}]}
  const scope=pythonComponentScope(item,[item,other])
  assert.equal(scope.sharedRequirements,true)
  assert.deepEqual(scope.callers,['render'])
  assert.deepEqual(scope.dependencies,[])
  assert.deepEqual(pythonComponentScope(other,[item,other]).dependencies,[{type:'uses',targetRef:'item:total'}])
  assert.deepEqual(scope.functionIds,['report'])
  assert.deepEqual(scope.capabilities,[{task:'sum',inputs:[{type:'number'}],outputs:[{type:'number'}]}])
  assert.doesNotMatch(JSON.stringify(scope),/hidden code|unrelated/)
  assert.equal(pythonComponentScope(item,[item,{...other,decision:'skip'}]).sharedRequirements,false)
  assert.equal(pythonComponentScope(item,[item,{...other,functionIds:['other']}]).sharedRequirements,false)
})

test('a standalone Python function may end before a file-reading driver only with pinned and independent evidence',async()=>{
  const {inspectFunctionPrefix}=await import('../commands/create/paper2plugin/python-entries.ts')
  const {readFunctionPrefix}=await import('../commands/create/paper2plugin/python-function-prefix.ts')
  const driver='with open("unavailable.json") as f:\n    rows=f.read()\n'
  const source='def total(xs):\n    return sum(xs)\n'+driver
  const evidence=await inspectFunctionPrefix(source,'total','3')
  assert.equal(evidence.firstLine,1)
  assert.equal(evidence.lastLine,2)
  assert.equal(evidence.inputLine,3)
  assert.throws(()=>readFunctionPrefix({...evidence,inputLine:2},source),/boundary/)
  assert.throws(()=>readFunctionPrefix(evidence,source.replace('sum(xs)','len(xs)')),/changed/)
  assert.ok(await inspectFunctionPrefix(source.replaceAll('\n','\r\n'),'total','3'))
  assert.equal(await inspectFunctionPrefix(source,'total','4'),undefined)
  assert.equal(await inspectFunctionPrefix(source.replace('json")','json","w")'),'total','3'),undefined)
  for(const definition of ['def total(xs): return sum(xs)+bias','@trace\ndef total(xs): return len(xs)',
    'def total(xs): return open(xs).read()','def total(xs): return xs.__class__',
    'def total(xs): return xs.invoke()','def total(xs): return [x+scale for x in xs]',
    'from tools import *\ndef total(xs): return len(xs)','def total(xs): return xs\ntotal=other',
    'sum=custom\ndef total(xs): return sum(xs)','def total(xs=prepare()): return len(xs)']){
    const content=definition+'\n'+driver
    assert.equal(await inspectFunctionPrefix(content,'total',String(definition.split('\n').length+1)),undefined,definition)
  }
})

test('only a contiguous independent function and import block can follow an unrelated missing input',async()=>{
  const {inspectFunctionPrefix}=await import('../commands/create/paper2plugin/python-entries.ts')
  const {readFunctionPrefix}=await import('../commands/create/paper2plugin/python-function-prefix.ts')
  const reader='rows = open("unavailable")\n'
  const imports='from math import fsum\n'
  const body='def total(xs):\n    return fsum(xs)\n'
  const code=reader+imports+body
  const boundary=await inspectFunctionPrefix(code,'total','1')
  assert.deepEqual([boundary.inputLine,boundary.importLine,boundary.firstLine,boundary.lastLine],[1,2,3,4])
  assert.throws(()=>readFunctionPrefix({...boundary,importLine:1},code),/boundary/)
  assert.throws(()=>readFunctionPrefix({...boundary,importLine:3},code),/boundary/)
  assert.throws(()=>readFunctionPrefix({...boundary,inputLine:2},code),/boundary/)
  assert.throws(()=>readFunctionPrefix(boundary,code.replace('math','cmath')),/changed/)
  assert.equal(await inspectFunctionPrefix(code,'total','2'),undefined)
  const table='import pandas as frame\nrows = frame.read_csv("input.csv")\n'+imports+body
  assert.equal((await inspectFunctionPrefix(table.replaceAll('\n','\r\n'),'total','2')).importLine,3)
  for(const bad of [reader.replace('")','", "w")')+imports+body,
      reader.replace('open','run')+imports+body,
      reader+imports+'side_effect()\n'+body,reader+imports+'@wrap\n'+body,
      reader+imports+body.replace('fsum(xs)','fsum(rows)'),
      reader+imports+body.replace('fsum(xs)','fsum(xs) + globals()["x"]'),
      reader+imports+body.replace('fsum(xs)','fsum(xs) + xs.__class__'),
      reader+imports+body.replace('fsum(xs)','fsum(xs) + xs.invoke()'),
      reader+'import sys\nsys.path.append("local")\n'+imports+body,
      reader+imports+body+'total = other\n',reader+imports+body+'fsum = other\n',
      reader+imports+body+'configure(fsum)\n',reader+'from .math import fsum\n'+body,
      reader+'from math import *\n'+body,reader+imports+imports+body,
      reader+imports+body.replace('fsum(xs)','fsum(xs) + next(i for i in rows)')]){
    assert.equal(await inspectFunctionPrefix(bad,'total','1'),undefined,bad)
  }
})

for(const driverFirst of [false,true])test('a reviewed Python function can run without the unrelated driver while preserving the entire upstream source, driver '+(driverFirst?'first':'last'),async t=>{
  const dir=workspace(t)
  const {revisePythonSource}=await import('../commands/create/paper2plugin/python-revision.ts')
  const driver='with open("batch-only.txt") as f:\n    batch=f.read()\n'
  const signature='def add(x: int, y: int = 2) -> int:\n'
  const content=driverFirst?driver+'from operator import add as combine\n'+signature+'    return combine(x,y)\n':
    signature+'    return x+y\n'+driver
  const original=await autoPythonDraft(content)
  assert.equal(original.draft.status,'produced',original.draft.error)
  const first=cli(['create','build','--draft',original.draft.draftId,'--accept',original.review.digest],2)
  assert.equal(first.graph.nodes[0].runStatus,'candidate')
  const parent=first.draft,receipt=parent.receipt,target=receipt.routingPlan.items[0].id
  const revise=(d,choice)=>revisePythonSource(d,parent,receipt,['review startup'],()=>assert.fail('unexpected remote scan'),
    async(prompt,parse)=>{
      assert.match(prompt,/functionPrefix/)
      assert.match(prompt,/functionContract/)
      assert.match(prompt,/"selectionReason":"add x and y"/)
      assert.doesNotMatch(prompt,/batch-only\.txt|return x\+y|return combine\(x,y\)/)
      if(driverFirst)assert.match(prompt,/"importLine":3/)
      return parse({choice})
    })
  const input=()=>parsePaperInput({...parent.paper,reviseTarget:target})
  assert.equal(await revise(input(),'plan'),undefined)
  const child=input(),plan=await revise(child,'refresh')
  assert.ok(plan,JSON.stringify({failure:parent.localInventory?.installationChecks?.[0]?.check?.reason,
    project:routeSources(child).bins[0].command.pythonProject,target:parent.localInventory?.targets?.[0]?.id}))
  assert.deepEqual(plan.bins,routeSources(parsePaperInput(child)).bins)
  const {entryAddDraftCommand}=await import('../commands/create/entry-add-draft.ts')
  const {produceAutoTargets}=await import('../commands/create/entry-add-auto.ts')
  const opts=new Map([['--parent-draft',parent.draftId],['--paper-input',JSON.stringify(child)],['--feedback','review startup']])
  const updated=await entryAddDraftCommand([parent.query],opts,false,undefined,
    d=>produceAutoTargets(d,d.paper,plan,parent,new Set([target])))
  assert.equal(updated.draft.status,'produced',updated.draft.error)
  assert.notEqual(updated.outcomes[0].entryId,receipt.outcomes[0].entryId)
  assert.equal(updated.draft.input.find(f=>f.filename===target+'.source.py').content,content)
  const cases=join(dir,'addition.json')
  writeFileSync(cases,JSON.stringify({schemaVersion:1,cases:[{input:{x:4},expected:6},{input:{x:0,y:-3},expected:-3}]}))
  if(driverFirst){
    const pending=cli(['create','build','--draft',updated.draft.draftId,'--accept',updated.review.digest],2)
    assert.equal(pending.graph.nodes[0].runStatus,'candidate')
    assert.match(pending.graph.nodes[0].reason,/--checks/)
  }
  const result=cli(['create','build','--draft',updated.draft.draftId,'--accept',updated.review.digest,'--checks',target+'='+cases])
  validGraph(result.graph)
  const row=result.graph.nodes[0]
  assert.equal(row.runStatus,'formal')
  assert.equal(row.pythonProject.functionPrefix.lastLine,driverFirst?5:2)
  assert.equal(row.pythonProject.functionPrefix.importLine,driverFirst?3:undefined)
  if(driverFirst){
    const {digest,...body}=structuredClone(result.graph)
    delete body.nodes[0].pythonCheck
    assert.throws(()=>assertPaperGraph({...body,digest:snapshotDigest(body)}),/require Python cases/)
  }
  assert.deepEqual(row.pythonCheck.cases.map(c=>c.passed),[true,true])
  const verification=cli(['install','verify',row.entryId,'--json'])
  assert.equal(verification.ready,true)
  assert.equal(verification.checks[0].check.status,'passed')
  assert.equal(verification.checks[0].trust,'formal')
})

test('a reviewed local import selection retains the full pinned module and runs the original callable',async t=>{
  const dir=workspace(t)
  const caller='src/numbers_demo/tools/ops.py'
  const original='from numbers_demo.common import numeric, retired\n\ndef combine(x,y): return numeric(x)+numeric(y)\n'
  const source=await project({...modules,[caller]:original})
  const view=await autoPythonDraft(parsePaperInput({materials:[source],targetType:'auto'}))
  const target=view.outcomes[0].id
  const first=cli(['create','build','--draft',view.draft.draftId,'--accept',view.review.digest],2)
  assert.equal(first.graph.nodes[0].runStatus,'candidate')
  assert.equal(first.draft.localInventory.installationChecks[0].failedImport.symbol,'retired')
  const parent=first.draft
  const child=cli(['create','revise','--draft',parent.draftId,'--target',target,'--feedback','Check unused local imports','--omit-unused-imports'],2)
  assert.equal(child.draft.status,'produced',child.draft.error)
  assert.notEqual(child.outcomes[0].entryId,first.outcomes[0].entryId)
  const spec=v=>JSON.parse(v.draft.input.find(f=>f.filename===target+'.paper.json').content)
  const {importSelection,...projectCopy}=spec(child).project
  assert.deepEqual(projectCopy,spec(view).project)
  assert.deepEqual(importSelection.omitted,['retired'])
  assert.equal(importSelection.caller,caller)
  assert.equal(importSelection.line,1)
  assert.match(importSelection.sha256,/^[a-f0-9]{64}$/)
  const savedModules=v=>JSON.parse(v.draft.input.find(f=>f.filename===target+'.python-modules.json').content)
  assert.equal(savedModules(child)[caller],original)
  assert.deepEqual(savedModules(child),savedModules(view))
  const cases=join(dir,'sum.json')
  writeFileSync(cases,JSON.stringify({schemaVersion:1,cases:[{input:{x:8},expected:10},{input:{x:-3,y:5},expected:2}]}))
  const result=cli(['create','build','--draft',child.draft.draftId,'--accept',child.review.digest,'--checks',target+'='+cases])
  validGraph(result.graph)
  const row=result.graph.nodes[0]
  assert.equal(row.runStatus,'formal')
  assert.deepEqual(row.pythonProject.importSelection,importSelection)
  assert.deepEqual(row.pythonCheck.cases.map(c=>c.passed),[true,true])
  assert.equal(cli(['install','verify',row.entryId,'--json']).ready,true)
  assert.equal(cli(['create','review','--draft',parent.draftId]).draft.localInventory.targets[0].available,false)
})

test('local import selection declines linked, reflective, ambiguous and unverifiable symbols',async()=>{
  const {inspectImportSelection}=await import('../commands/create/paper2plugin/python-entries.ts')
  const {readImportSelection}=await import('../commands/create/paper2plugin/python-import-selection.ts')
  const {intakeHash}=await import('../core/shared/fs-lock.ts')
  const call='from math_lib import add, retired\n'
  const source='def add(x,y): return x+y\n'
  const files={'main.py':call,'math_lib.py':source}
  const project=modules=>({entry:'main.py',root:'',missing:[],files:Object.entries(modules).map(([path,text])=>({path,sha256:intakeHash(text)}))})
  const inspect=(modules,symbol='retired')=>inspectImportSelection(project(modules),modules,'main.py#L1','math_lib.py','math_lib',symbol)
  const accepted=await inspect(files)
  assert.deepEqual(accepted.omitted,['retired'])
  assert.equal(accepted.sha256,intakeHash('from math_lib import add\n'))
  assert.equal(await inspect(files,'add'),undefined)
  for(const extra of ['retired(0)','s="retired"','x=globals()','x=eval(expr)','dir(module)','import inspect',
    'from elsewhere import *','x=module.__dict__','from math_lib import retired as alias',
    'from builtins import globals as mapping','from sys import _getframe as lookup','x=sys._getframe()',
    'x="ret\\u0069red"','x=ｒｅｔｉｒｅｄ','x=module.ｒｅｔｉｒｅｄ']){
    assert.equal(await inspect({...files,'main.py':call+extra}),undefined,extra)
  }
  for(const header of ['from math_lib import retired','from math_lib import add, retired as r',
    'from math_lib import (add, retired)','from math_lib import add, retired; run()',
    'from math_lib import add, retired, retired','from .math_lib import add, retired']){
    assert.equal(await inspect({...files,'main.py':header}),undefined,header)
  }
  for(const extra of ['def __getattr__(name): return add','from elsewhere import *','retired = add',
    'if cond: retired=add','exec(expr)','__all__=["add"]']){
    assert.equal(await inspect({...files,'math_lib.py':source+extra}),undefined,extra)
  }
  assert.equal(await inspect({...files,'other.py':'def read(module):return module.retired'}),undefined)
  for(const delta of [{omitted:['add']},{line:3},{caller:'../main.py'},{provider:'other.py'},
    {omitted:['retired','retired']},{sha256:'f'.repeat(64)},{replacement:'return True'}])
    assert.throws(()=>readImportSelection({...accepted,...delta},project(files),files))
})

test('source refresh rebinds just the CLI pins and never edits the dependent Skill procedure',async()=>{
  const {renderSkill,refreshSkillBindings,skillProcedure}=await import('../commands/create/paper2plugin/route-skill.ts')
  const item={id:'process-sample',type:'skill',expected:['give result'],gaps:[],requires:['compute'],
    skill:{input:'numbers',steps:['compute'],toolRefs:['bin:compute'],output:'total',success:'complete'}}
  const first={entryId:'cli:user/added/'+'a'.repeat(24),version:'b'.repeat(64),
    ref:'bin:compute',required:true,tool:'bash',bin:'sample-total'}
  const next={...first,entryId:'cli:user/added/'+'c'.repeat(24),version:'d'.repeat(64)}
  const author={description:'Compute a total from input numbers.',positive:'two valid numbers',
    negative:'missing numbers',steps:[{action:'sum',calls:[{when:'valid input',toolRef:first.ref,parameters:'numbers'}],
      result:'total',failure:'stop'}]}
  const {files,entry}=renderSkill(item,[first],author)
  const saved=structuredClone(files)
  const run=(binding=next,source=files)=>refreshSkillBindings(item,[first],[binding],source,entry.description)
  const {previous,updated}=run()
  assert.deepEqual(previous,entry)
  assert.deepEqual(updated,renderSkill(item,[next],author))
  assert.notEqual(updated.entry.stable_id,entry.stable_id)
  assert.equal(skillProcedure(files[0].content),skillProcedure(updated.files[0].content))
  assert.deepEqual(files,saved)
  for(const change of [{ref:'bin:other'},{bin:'different'},{required:false},{tool:'mcp__other'}])
    assert.throws(()=>run({...next,...change}),/permission changed/)
  assert.throws(()=>run(first),/expected a refreshed/)
  for(const change of [s=>s.replace(first.version,next.version),s=>s+'\n'+first.entryId,s=>s+'\n## 固定工具映射\n']){
    const changed=structuredClone(files)
    changed[0].content=change(changed[0].content)
    assert.throws(()=>run(next,changed),/generated mapping/)
  }
  const changed=structuredClone(files)
  changed[1].content=changed[1].content.replace('two valid numbers','something else')
  assert.throws(()=>run(next,changed),/metadata changed/)
})

test('explicit source refresh rejects mixed revision modes before reading any draft or evidence',async()=>{
  const {createCommand}=await import('../commands/create/create-cli.ts')
  const base=['revise','--draft','a-'+'1'.repeat(20),'--feedback','Inspect pinned imports','--refresh-source']
  await assert.rejects(createCommand(base),/--refresh-source requires one Python/)
  await assert.rejects(createCommand([...base,'--target','add','--omit-unused-imports']),/--omit-unused-imports requires one Python/)
  for(const other of [['--role','permissions'],['--review-requirements'],['--from','absent','--rule-ranges','absent'],
    ['--tests','absent','--module','absent']]){
    await assert.rejects(createCommand([...base,'--target','sum',...other]),/--refresh-source requires one Python/)
  }
})

function standaloneFiles() {
  return {
    'src/__init__.py':'',
    'src/numbers_demo/__init__.py':'',
    'src/numbers_demo/tools/__init__.py':'from .sums import add\nfrom .other import multiply\n',
    [entry]:'def add(x:int,y:int=2)->int:\n    return x+y\n',
    'src/numbers_demo/tools/other.py':[
      'import importlib','dependency="src.numbers_demo.tools.unpublished"',
      'helper=importlib.import_module(dependency)','def multiply(x,y): return helper.multiply(x,y)',''].join('\n'),
  }
}

test('refreshing a required Python CLI keeps a separate caller frozen and renews its dependency review',async t=>{
  workspace(t)
  const provider=await project(standaloneFiles())
  const caller=await captureWebOrRepoSource(blob.replace('/Example/','/Reporter/'),remote(
    'def report(x: int, y: int) -> str:\n    return str(x+y)\n'))
  const input=parsePaperInput({materials:[provider,caller],targetType:'auto'})
  const original=await autoPythonDraft(input,undefined,items=>{
    const report=items.find(t=>t.id==='report')
    report.requires=['add']
    report.relations=[{type:'requires',targetRef:'item:add',condition:'always',evidence:report.evidence[0]}]
  })
  const initial=cli(['create','build','--draft',original.draft.draftId,'--accept',original.review.digest],2)
  const child=cli(['create','revise','--draft',initial.draft.draftId,'--target','add',
    '--feedback','Inspect the provider import root. Preserve the dependent renderer.','--refresh-source'],2)
  assert.equal(child.draft.status,'produced',child.draft.error)
  const row=(v,name)=>v.draft.receipt.outcomes.find(o=>o.id===name)
  const old=row(initial,'report'),current=row(child,'report')
  assert.notEqual(row(child,'add').entryId,row(initial,'add').entryId)
  assert.equal(current.outcome,'generated')
  assert.deepEqual({...current,review:old.review},old)
  const files=v=>v.draft.input.filter(f=>f.filename.startsWith('report.'))
  assert.deepEqual(files(initial),files(child))
  assert.notEqual(current.review.subject.dependenciesSha256,old.review.subject.dependenciesSha256)
  assert.equal(current.review.status,'not-assessed')
  assert.deepEqual(child.routingPlan.items,initial.routingPlan.items)
  const {admissionScope}=await import('../commands/create/entry-auto-admission.ts')
  assert.deepEqual([...admissionScope(child.draft.receipt,'report')],['report','add'])
  assert.deepEqual([...admissionScope(child.draft.receipt,'add')],['add'])
  assert.equal(child.draft.localInventory,undefined)
})

test('a missing sibling in package initialization can use a verified standalone module root',async t=>{
  const dir=workspace(t)
  const files=standaloneFiles()
  const material=await project(files)
  const view=await autoPythonDraft(parsePaperInput({materials:[material],targetType:'auto'}))
  const target=view.outcomes[0].id
  const first=cli(['create','build','--draft',view.draft.draftId,'--accept',view.review.digest],2)
  const earlier=first.draft.localInventory.installationChecks[0]
  assert.equal(first.graph.nodes[0].runStatus,'candidate')
  assert.equal(earlier.check.reason,'incomplete pinned Python modules: src/numbers_demo/tools/unpublished.py')
  assert(earlier.pythonSourceReview)
  const child=cli(['create','revise','--draft',first.draft.draftId,'--target',target,
    '--feedback','Check the import root against the observed package failure','--refresh-source'],2)
  assert.equal(child.draft.status,'produced',child.draft.error)
  assert.notEqual(child.outcomes[0].entryId,first.outcomes[0].entryId)
  const content=(v,file)=>v.draft.input.find(f=>f.filename===target+file).content
  for(const name of ['.python-modules.json','.source.py'])assert.equal(content(child,name),content(view,name))
  const spec=v=>JSON.parse(content(v,'.paper.json'))
  const before=spec(view)
  assert.equal(before.project.root,'')
  assert.deepEqual(spec(child),{...before,project:{...before.project,missing:[],root:'src/numbers_demo/tools',supportRoots:['src']}})
  const cases=join(dir,'sum.json')
  writeFileSync(cases,JSON.stringify({schemaVersion:1,cases:[{input:{x:8},expected:10},{input:{x:-3,y:5},expected:2}]}))
  const verified=cli(['create','build','--draft',child.draft.draftId,'--accept',child.review.digest,'--checks',target+'='+cases])
  validGraph(verified.graph)
  assert.equal(verified.graph.nodes[0].runStatus,'formal')
  assert.deepEqual(verified.graph.nodes[0].pythonCheck.cases.map(c=>c.passed),[true,true])
  assert.equal(cli(['install','verify',verified.graph.nodes[0].entryId,'--json']).ready,true)
  assert.equal(cli(['create','review','--draft',first.draft.draftId]).draft.localInventory.targets[0].available,false)
})

test('standalone root diagnosis rejects package-dependent code and unrelated missing imports',async()=>{
  const {standaloneModuleOffer}=await import('../commands/create/paper2plugin/python-revision.ts')
  const files=standaloneFiles()
  const probe=(await project(files)).repoProbe
  const selected=probe.pythonEntries.find(e=>e.name==='add')
  assert(selected)
  const missing=['src.numbers_demo.tools.unpublished']
  assert.equal(await standaloneModuleOffer(probe,selected,[],'incomplete pinned Python modules: another.py'),undefined)
  assert.equal(await standaloneModuleOffer(probe,selected,missing),undefined)
  // An older manifest may only expose the missing module at startup.
  probe.pythonProjects.projects[selected.path].missing=[]
  const found=await standaloneModuleOffer(probe,selected,missing)
  assert.equal(found?.summary.standaloneModule.sibling,'src/numbers_demo/tools/other.py')
  for(const problem of [[],['another'],[...missing,...missing],['src.numbers_demo.tools.sums'],['src.numbers_demo.tools.other']])
    assert.equal(await standaloneModuleOffer(probe,selected,problem),undefined)
  const init='src/numbers_demo/tools/__init__.py'
  const sibling='src/numbers_demo/tools/other.py'
  for(const patch of [
    {[entry]:'from .other import multiply\n'+files[entry]},
    {[entry]:'import importlib\n'+files[entry]},
    {[entry]:files[entry].replace('return x+y','return len(__package__) + x+y')},
    {[entry]:files[entry].replace('return x+y','return globals()["n"]+x+y')},
    {[entry]:files[entry]+'add = other\n'},
    {[init]:files[init].replace('import add','import removed')},
    {[init]:files[init]+'configure(add)\n'},
    {[init]:files[init]+'from .other import multiply as add\n'},
    {[init]:files[init]+'add.enabled=True\n'},
    {[sibling]:files[sibling]+'configure(add)\n'},
    {[sibling]:files[sibling]+'add.enabled=True\n'},
    {[sibling]:files[sibling].replace('def multiply','@configure(add)\ndef multiply')},
    {'src/numbers_demo/__init__.py':'configure()\n'},
    {[sibling]:files[sibling].replace('unpublished','elsewhere')},
  ]){
    const current=(await project({...files,...patch})).repoProbe
    const python=current.pythonEntries.find(e=>e.name==='add')
    assert(python&&current.pythonProjects?.projects[python.path],Object.keys(patch).join(','))
    current.pythonProjects.projects[python.path].missing=[]
    assert.equal(await standaloneModuleOffer(current,python,missing),undefined)
  }
  const wrong=structuredClone(probe)
  wrong.samples[selected.path]+='\n'
  await assert.rejects(standaloneModuleOffer(wrong,selected,missing),/digest mismatch/)
})

test('a pinned rescan can correct only import scope without replacing a single source byte',async()=>{
  const {sourceOffer}=await import('../commands/create/paper2plugin/python-revision.ts')
  const files={...modules,[entry]:modules[entry]+'if False:\n    import optional_lib\n'}
  const current=(await project(files)).repoProbe
  const python=current.pythonEntries.find(e=>e.name==='add')
  assert(python)
  const before=structuredClone(current)
  const original=before.pythonProjects.projects[python.path]
  assert.equal(original.entry,entry)
  const dep=original.dependencies.find(d=>d.module==='optional_lib')
  assert.equal(dep.scope,'conditional')
  dep.scope='direct'
  const offer=sourceOffer(before,current,python)
  assert.deepEqual(offer.summary.scopeChanges,[{module:'optional_lib',from:'direct',to:'conditional'}])
  assert.deepEqual(offer.summary.added,[])
  assert.deepEqual(offer.revised.projects[python.path].files,original.files)
  assert.equal(dep.scope,'direct')
  assert.equal(sourceOffer(current,current,python),undefined)
})

test('DSH selects only a complete same-revision Python rescan and cannot replace frozen files',async t=>{
  const dir=workspace(t)
  const {sourceOffer,revisePythonSource}=await import('../commands/create/paper2plugin/python-revision.ts')
  const missing='src/numbers_demo/tools/ops.py'
  const limited=await project(modules,{unavailable:missing}),fresh=await project(modules)
  const before=limited.repoProbe,after=fresh.repoProbe
  const parent=await autoPythonDraft(parsePaperInput({materials:[limited],targetType:'auto'}))
  assert.equal(parent.draft.status,'produced',parent.draft.error)
  const first=cli(['create','build','--draft',parent.draft.draftId,'--accept',parent.review.digest],2)
  assert.equal(first.graph.nodes[0].runStatus,'candidate')
  const receipt=parent.draft.receipt
  const input=parsePaperInput({...parent.draft.paper,reviseTarget:receipt.routingPlan.items[0].id})
  const {bins}=routeSources(input),python=bins[0].command.python
  const original=snapshotDigest(before)
  const offer=sourceOffer(before,after,python)
  assert(offer.summary.added.includes(missing))
  assert.deepEqual(offer.revised.projects[python.path].missing,[])
  assert.equal(sourceOffer(before,before,python),undefined)
  assert.equal(sourceOffer(before,{...after,repository:root+'2'},python),undefined)
  assert.equal(sourceOffer(before,{...after,revision:'b'.repeat(40)},python),undefined)
  assert.equal(sourceOffer(before,{...after,pythonEntries:[]},python),undefined)
  const changed=async file=>(await project({...modules,[file]:modules[file]+'\n# changed\n'})).repoProbe
  assert.equal(sourceOffer(before,await changed(entry),python),undefined)
  assert.equal(sourceOffer(before,await changed('src/numbers_demo/__init__.py'),python),undefined)
  let scans=0
  const scan=async(owner,repo,get,pin)=>{
    assert.equal(root,'https://github.com/'+owner+'/'+repo)
    assert.deepEqual(pin,{revision:sha,subdirectory:before.subdirectory,pythonPath:python.path})
    scans++
    return after
  }
  const review=response=>async(prompt,parse)=>{
    assert.match(prompt,/source_review/)
    assert.match(prompt,/ops\.py/)
    assert.doesNotMatch(prompt,/def combine|def numeric/)
    return parse(response)
  }
  const revise=(data,choice)=>revisePythonSource(data,parent.draft,receipt,['complete the local imports'],scan,review(choice))
  assert.equal(await revise({...input,offline:true},{choice:'refresh'}),undefined)
  assert.equal(scans,0)
  await assert.rejects(revise(input,{choice:'refresh',source:'injected'}))
  await assert.rejects(revise(input,{choice:'install'}))
  assert.equal(await revise(input,{choice:'plan'}),undefined)
  assert.equal(snapshotDigest(before),original)
  const child=structuredClone(input)
  const plan=await revise(child,{choice:'refresh'})
  const explicit=structuredClone(input)
  assert.deepEqual(await revisePythonSource(explicit,parent.draft,receipt,['inspect pin'],scan,'refresh'),plan)
  assert.deepEqual(child,explicit)
  assert.equal(await revisePythonSource(structuredClone(input),parent.draft,receipt,['inspect pin'],async()=>before,'refresh'),undefined)
  assert.equal(snapshotDigest(before),original)
  assert.equal(snapshotDigest(parent.draft.paper.materials[0].repoProbe),original)
  assert.deepEqual(receipt.routingPlan.bins[0].command.pythonProject.missing,[missing])
  assert.deepEqual(plan.bins,routeSources(parsePaperInput(child)).bins)
  const {entryAddDraftCommand}=await import('../commands/create/entry-add-draft.ts')
  const {produceAutoTargets}=await import('../commands/create/entry-add-auto.ts')
  const opts=new Map([['--parent-draft',parent.draft.draftId],['--paper-input',JSON.stringify(child)],
    ['--feedback','complete the local imports']])
  const revised=await entryAddDraftCommand([parent.draft.query],opts,false,undefined,
    d=>produceAutoTargets(d,d.paper,plan,parent.draft,new Set([child.reviseTarget])))
  assert.equal(revised.draft.status,'produced',revised.draft.error ?? revised.outcomes?.[0]?.reason)
  assert.notEqual(revised.outcomes[0].entryId,receipt.outcomes[0].entryId)
  const completed=cli(['create','build','--draft',revised.draft.draftId,'--accept',revised.review.digest])
  validGraph(completed.graph)
  assert.equal(completed.graph.nodes[0].runStatus,'formal')
  assert.deepEqual(completed.graph.nodes[0].pythonProject,offer.revised.projects[python.path])
  const verification=cli(['install','verify',completed.graph.nodes[0].entryId,'--json'])
  const resumed=cli(['create','build','--draft',revised.draft.draftId,'--resume'])
  await archivePythonResult(dir,first,verification,resumed)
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

test('Python case authors recover the complete selected public docstring without changing the reviewed preview',async t=>{
  workspace(t)
  const {pythonSubject,derivePythonChecks}=await import('../commands/create/paper2plugin/python-cases.ts')
  const preview='🧮'.repeat(240)
  const code=py.replace('    print', '    """'+preview+'\n    Returns the integer sum of x and y."""\n    print')+
    '\ndef other():\n    """PRIVATE_OTHER_DOC"""\n    return 2\n'
  const {draft}=await autoPythonDraft(code),digest=snapshotDigest(draft)
  const subject=await pythonSubject(draft,'add')
  assert.equal(subject.python.description,preview+'\nReturns the integer sum of x and y.')
  assert.equal(snapshotDigest(draft),digest)
  const short=JSON.parse(draft.input.find(f=>f.filename==='add.paper.json').content).python
  assert.equal(short.description,preview)
  const seen=[]
  const result=await derivePythonChecks(subject,stage=>(prompt,parse)=>{
    seen.push(stage)
    assert.match(prompt,/Returns the integer sum/)
    assert.doesNotMatch(prompt,/PRIVATE_OTHER_DOC|return x\+y|print\("progress"\)/)
    if(stage==='5-02-python')return parse({inputs:[{x:7,y:1},{x:1,y:0}]})
    const rows=JSON.parse(prompt.split('<inputs>\n')[1].split('\n</inputs>')[0])
    return parse({expected:rows.map(r=>r.x+r.y)})
  })
  assert.deepEqual(seen,['5-02-python','5-02-python-expected','5-02-python-expected'])
  assert.deepEqual(result.data.cases.map(r=>r.expected),[8,1])
})

test('Python contract citations stay scoped to the reviewed function and exclude repository materials',async t=>{
  workspace(t)
  const {pythonSubject,derivePythonChecks}=await import('../commands/create/paper2plugin/python-cases.ts')
  const {draft}=await autoPythonDraft(py+'\n'+py.replace('def add(','def total('))
  const plan=draft.receipt.routingPlan
  const selected=plan.items.find(t=>t.id==='add')
  const paper='The operation is the sum of both integers. </python_contract> An omitted y is two. OTHER_RESULT.'
  draft.paper.materials.push({name:'rules.txt',source:'user-provided:rules.txt',text:paper,sha256:'a'.repeat(64)})
  const sourceRef='paper:2'
  plan.sourceDigests[sourceRef]=snapshotDigest(paper)
  plan.snapshotId=snapshotDigest(plan.sourceDigests)
  const need=plan.needs.find(n=>n.id==='add')
  const first={sourceRef,quote:'The operation is the sum of both integers.'}
  const second={sourceRef,quote:'</python_contract> An omitted y is two.'}
  need.parts=[{...need,id:'left',evidence:first,supplementaryEvidence:[second]},
    {...need,id:'right',evidence:first}]
  plan.needs.find(n=>n.id==='total').evidence={sourceRef,quote:'OTHER_RESULT.'}
  assert(draft.paper.materials[0].repoProbe)
  selected.evidence.push(first,{sourceRef:'paper:1',quote:'SECRET_SOURCE_MARKER'})
  const subject=await pythonSubject(draft,'add')
  assert.deepEqual(subject.citations,[{...first,functionIds:['add']},{...second,functionIds:['add']}])
  let prompts=0
  await derivePythonChecks(subject,stage=>(message,parse)=>{
    prompts++
    assert.equal(message.split('</python_contract>').length,2)
    assert.doesNotMatch(message,/OTHER_RESULT|SECRET_SOURCE_MARKER|return x\+y/)
    const contract=JSON.parse(message.split('<python_contract>\n')[1].split('\n</python_contract>')[0])
    assert.deepEqual(contract.citations,subject.citations)
    if(stage==='5-02-python')return parse({inputs:[{x:2,y:3},{x:0}]})
    const rows=JSON.parse(message.split('<inputs>\n')[1].split('\n</inputs>')[0])
    return parse({expected:rows.map(r=>r.x+(r.y??2))})
  })
  assert.equal(prompts,3)
  draft.paper.materials[1].text+=' '
  await assert.rejects(pythonSubject(draft,'add'),/paper source changed/)
  draft.paper.materials[1].text=paper
  second.quote='not in this document'
  await assert.rejects(pythonSubject(draft,'add'),/paper citation changed/)
})

test('Python contract expansion verifies the pinned class and rejects mismatched, secret or oversized descriptions',async()=>{
  const {pythonContractDescription}=await import('../commands/create/paper2plugin/python-entries.ts')
  const {derivePythonChecks}=await import('../commands/create/paper2plugin/python-cases.ts')
  const prefix='x'.repeat(240)
  const code=['raise RuntimeError("must not import")',...['One','Two'].map(owner=>
    'class '+owner+':\n    def count(self, n: int) -> int:\n        """'+prefix+owner+'"""\n        return n')].join('\n')
  const rows=await inspectPythonFiles({'counts.py':code})
  const py=rows.find(r=>r.name==='Two.count')
  assert.equal(await pythonContractDescription(py,code),prefix+'Two')
  await assert.rejects(pythonContractDescription(py,code+'\n'),/source changed/)
  await assert.rejects(pythonContractDescription({...py,returns:'str'},code),/reviewed declaration/)
  await assert.rejects(pythonContractDescription({...py,description:'z'.repeat(240)},code),/reviewed declaration/)
  for(const note of ['sk-'+'a'.repeat(27),'a'.repeat(132000)]){
    const source=code.replace(prefix+'Two',prefix+note)
    const entry=(await inspectPythonFiles({'counts.py':source})).find(r=>r.name===py.name)
    const description=await pythonContractDescription(entry,source)
    let attempts=0
    await assert.rejects(derivePythonChecks({python:{...entry,description},requirements:[],entryId:'test'},()=>{attempts++}))
    assert.equal(attempts,0)
  }
})

test('Python task design validates public arguments and withholds answers from both blind calculations',async()=>{
  const {checkPythonInputs,derivePythonChecks}=await import('../commands/create/paper2plugin/python-cases.ts')
  const [python]=await inspectPythonFiles({'add.py':py})
  const inputs=[{x:3,y:2},{x:0,y:2}]
  assert.deepEqual(checkPythonInputs(python,inputs),inputs)
  for (const bad of [[{x:'3'},{x:0}], [{x:2.3},{x:3}], [{y:3},{}],[{x:1,z:2},{x:0}], [{x:1},{x:1}], [{x:1}]]) assert.throws(()=>checkPythonInputs(python,bad))
  const instance={...python,method:{kind:'instance',constructorParameters:[{name:'bias',required:true}]}}
  const nested=inputs.map(args=>({args,init:{bias:2}}))
  assert.deepEqual(checkPythonInputs(instance,nested),nested)
  assert.throws(()=>checkPythonInputs(instance,inputs))
  assert.throws(()=>checkPythonInputs(instance,nested.map(({args})=>({args}))))
  const subject={python,requirements:[],entryId:'test'}
  const derive=(response,design={inputs})=>{
    let calls=0
    return derivePythonChecks(subject,stage=>(message,parse)=>{
      assert.doesNotMatch(message,/print\("progress"\)|PRIVATE_IMPLEMENTATION_MARKER/)
      if (stage==='5-02-python') return parse(design)
      assert.equal(stage,'5-02-python-expected')
      const rows=JSON.parse(message.split('<inputs>\n')[1].split('\n</inputs>')[0])
      assert.deepEqual(rows,calls++?[...inputs].reverse():inputs)
      return parse(response(rows,calls))
    })
  }
  const ok=await derive(rows=>({expected:rows.map(c=>c.x+c.y)}))
  assert.deepEqual(ok.data.cases.map(c=>c.expected),[5,2])
  assert.match((await derive(()=>({expected:[5,2]}))).unavailable,/第 1、2 例独立复算不一致/)
  const different=await derive((rows,call)=>({expected:call===1?[5,2]:[123456,5]}))
  assert.match(different.unavailable,/第 2 例独立复算不一致/)
  assert.doesNotMatch(different.unavailable,/123456/)
  assert.match((await derive(()=>({expected:[1,1]}))).unavailable,/两例返回值相同/)
  await assert.rejects(derive(()=>({expected:['5','2']})),/expected/)
  const array={...python,parameters:[{name:'values',annotation:'Optional[List[int]]',required:true}]}
  checkPythonInputs(array,[{values:[1,2]},{values:null}])
  assert.throws(()=>checkPythonInputs(array,[{values:[true]},{values:[2]}]),/values/)
  const gaps=await derive((rows,call)=>({unavailable:call===1?'missing type':'missing units'}))
  assert.match(gaps.unavailable,/独立复算.*missing type.*missing units/)
  assert.equal((await derive(()=>({unavailable:'unknown'}))).unavailable.split('unknown').length,2)
  assert.match((await derive(()=>assert.fail(),{unavailable:'no contract'})).unavailable,/设计两组输入.*no contract/)
  await assert.rejects(derive(()=>({expected:[5,2],code:'arbitrary'})))
})

test('service review identifies the selected method without disclosing argument values or assuming a live service',async t=>{
  workspace(t)
  const {createHash}=await import('node:crypto')
  const {inspectServiceCalls}=await import('../commands/create/paper2plugin/python-entries.ts')
  const path='core/adapter.py'
  const review=(source,name='Runner.submit',sha256=createHash('sha256').update(source).digest('hex'))=>
    inspectServiceCalls({name,sha256},{path,source})
  const code='class Runner:\n'+
    '    def __init__(self, api_base, api_key):\n'+
    '        self.transport=SDK.Client(endpoint=api_base, api_key=api_key)\n'+
    '    def helper(self):\n        return self.transport.other.call()\n'+
    '    def submit(self, text):\n'+
    '        def nested():\n            return self.transport.test.ignored()\n'+
    '        return self.transport.chat.completions.create(input=text, private="unused-default")\n'
  assert.deepEqual(await review(code),[{path,line:9,method:'chat.completions.create'}])
  assert.deepEqual(await review(code,'Runner.helper'),[{path,line:5,method:'other.call'}])
  const indirect=code+'    def run(self, text):\n        return self.submit(text)\n'
  assert.deepEqual(await review(indirect,'Runner.run'),[{path,line:9,method:'chat.completions.create'}])
  assert.deepEqual(await review(code.replace('chat.completions','completions')),[{path,line:9,method:'completions.create'}])
  assert.deepEqual(await review(code.replace('chat.completions','private.secret')),[])
  assert.deepEqual(await review(code.replace('return self.transport.chat','self.transport=another\n        return self.transport.chat')),[])
  assert.deepEqual(await review(code.replace('self.transport.chat','getattr(self.transport,"chat")')),[])
  assert.deepEqual(await review(code,'Runner.unknown'),[])
  await assert.rejects(review(code,'Runner.submit','0'.repeat(64)),/invalid service entry source/)
  const direct='def submit(text, api_token):\n    client=Client(api_token=api_token)\n    return client.text.generate(text)\n'
  assert.deepEqual(await review(direct,'submit'),[{path,line:3,method:'text.generate'}])
  assert.deepEqual(await review(direct.replace('api_token=api_token','option="api_key=anything"'),'submit'),[])
  const global='client=SDK(base_url=source)\ndef run(value):\n    return client.events.submit(value)\n'
  assert.deepEqual(await review(global,'run'),[{path,line:3,method:'events.submit'}])
  assert.deepEqual(await review(global.replace('run(value)','run(value,client)'),'run'),[])
  assert.deepEqual(await review(direct.replace('return client.text.generate(text)','client=Other()\n    return client.text.generate(text)'),'submit'),[])
})

test('service input review distinguishes a required call argument from an environment grant',async t=>{
  workspace(t)
  const {inspectPythonResources}=await import('../commands/create/entry-add-auto.ts')
  const code='def add(x:int, api_key:str, baseUrl:str, access_token:str="")->int:\n    return x+1\n'
  const {draft}=await autoPythonDraft(code)
  const {receipt}=draft,item=receipt.routingPlan.items[0]
  const refs=['EXAMPLE_API_KEY','EXAMPLE_BASE_URL','EXAMPLE_ACCESS_TOKEN','UNRELATED_KEY']
  item.requiredResources=refs.map(configRef=>({type:'service',configRef,name:configRef,required:true}))
  const digest=snapshotDigest(draft)
  const info=await inspectPythonResources(draft,receipt,item.id,refs)
  assert.deepEqual(info.serviceArgumentHints,[
    {configRef:'EXAMPLE_API_KEY',paths:['api_key']},
    {configRef:'EXAMPLE_BASE_URL',paths:['baseUrl']},
  ])
  assert.equal(info.sites.length,0)
  assert(info.reviewNotes.every(note=>note.includes('--json -')))
  assert.deepEqual(info.optionalServiceArgumentHints,[{configRef:'EXAMPLE_ACCESS_TOKEN',paths:['access_token']}])
  assert.equal(info.serviceCalls,undefined)
  assert.equal((await inspectPythonResources(draft,receipt,item.id,refs.slice(2))).serviceArgumentHints,undefined)
  assert.equal(snapshotDigest(draft),digest)
})

async function autoPythonDraft(code=py,requiredResources,editItems=()=>{}) {
  const {entryAddDraftCommand}=await import('../commands/create/entry-add-draft.ts')
  const {produceAutoTargets}=await import('../commands/create/entry-add-auto.ts')
  const input=typeof code==='string'?parsePaperInput({materials:[await captureWebOrRepoSource(blob,remote(code))],targetType:'auto'}):code
  const {bins,sources}=routeSources(input)
  const sourceDigests=Object.fromEntries([...sources].map(([key,value])=>[key,snapshotDigest(value)]))
  const need={input:'two integers',operation:'add x and y',output:'their sum',success:'the total',constraints:[]}
  const needs=[],items=[]
  for (const b of bins) {
    const id=b.command.python.name
    const evidence={sourceRef:b.sourceRef,quote:'def '+id+'('}
    needs.push({...need,id,evidence})
    items.push({id,binRef:b.ref,type:'cli',reason:need.operation,evidence:[evidence],decision:'generate',functionIds:[id],
      ...(requiredResources?{requiredResources}:{}),
      declarations:[],gaps:[],relations:[],requires:[],expected:[],role:null,skill:null,reuseRef:null,mechanism:null,
      capabilities:[{domain:'general',subdomain:'arithmetic',task:'addition',inputs:[{type:'number'}],
        outputs:[{type:'number'}],database:[],evidence}]})
  }
  editItems(items)
  const plan={schemaVersion:1,bins,sourceDigests,snapshotId:snapshotDigest(sourceDigests),needs,items,candidates:[],pending:[]}
  return entryAddDraftCommand(['sum two numbers'],new Map([['--paper-input',JSON.stringify(input)]]),false,undefined,
    draft=>produceAutoTargets(draft,draft.paper,plan))
}

test('create review identifies a caller-only capability without changing the draft or the acceptance digest',async t=>{
  workspace(t)
  const code='def add(x, y):\n    return x + y\n\ndef total(x, y):\n    return add(x,y) ** 2\n'
  const initial=await autoPythonDraft(code,undefined,items=>{
    const add=items.find(item=>item.id==='add')
    const caller=items.find(item=>item.id==='total')
    add.capabilities.push({...caller.capabilities[0],task:'squared-sum'})
  })
  const view=cli(['create','review','--draft',initial.draft.draftId])
  assert.deepEqual(view.draft,initial.draft)
  assert.equal(view.review.digest,initial.review.digest)
  assert.deepEqual(view.components,initial.components)
  assert.equal(view.endpoint,initial.endpoint)
  assert.equal(view.pythonCapabilityReviews.length,1)
  const note=view.pythonCapabilityReviews[0]
  assert.deepEqual([note.targetId,note.capabilityIndex,note.relation,note.selected.name,note.cited.name],
    ['add',1,'cited-caller','add','total'])
  assert.match(view.next,/pythonCapabilityReviews/)
})

test('dataset argument review follows local calls but excludes implicit file, SDK and environment dependencies',async t=>{
  workspace(t)
  const {inspectInputDataset}=await import('../commands/create/paper2plugin/python-entries.ts')
  const {intakeHash}=await import('../core/shared/fs-lock.ts')
  const dataset={configRef:'TEST_INPUT_DIR',type:'dataset',required:true,name:'Example rows'}
  const inspect=(source,resource=dataset,parameters=[{name:'rows',annotation:'list[int]',required:true}])=>
    inspectInputDataset({name:'score',sha256:intakeHash(source),parameters},source,resource)
  const ok='def score(rows: list[int]): return total(rows)\ndef total(data): return sum(data)'
  assert.deepEqual(await inspect(ok),{name:dataset.name,previousConfigRef:dataset.configRef,arguments:['rows'],functionLines:[1,2]})
  assert.equal(await inspect(ok,{...dataset,type:'model'}),undefined)
  assert.equal(await inspect(ok,{...dataset,type:'service'}),undefined)
  assert.equal(await inspect(ok,{...dataset,required:false}),undefined)
  assert.equal(await inspect(ok,dataset,[{name:'rows',annotation:'list[int]',required:false}]),undefined)
  for(const code of [ok+'\nscore=fallback',ok+'\ntotal=other',ok+'\nsum=custom',ok+'\nimport extra as score',
    'from sdk import total\n'+ok,ok+'\ncache=os.getenv("TEST_INPUT_DIR")','@trace\n'+ok,
    'def sum(rows): return open(rows[0]).read()\n'+ok,
    'import pathlib\ncache=pathlib.Path("data").read_text()\n'+ok,'import external_sdk\n'+ok,
    'if True:\n    data=fetch()\n'+ok,'import os\ndata=os.getenv(get_name())\n'+ok,
    'def score(rows): return total(rows)\ndef total(data): return open(data[0]).read()',
    'def score(rows): return rows.fetch()','def score(rows): return 4',
    'def score(rows): return [x+config for x in rows]','def score(rows): return globals()["load"](rows)',
    'def score(rows):\n    rows=[]\n    return len(rows)','def score(rows): return choose()(rows)',
    'def score(rows):\n    import os\n    return os.getenv(rows[0])']){
    assert.equal(await inspect(code),undefined,code)
  }
})

test('dataset review binds a literal sibling loader and follows only unambiguous field types',async t=>{
  const dir=workspace(t)
  const {inspectInputDataset,pythonBin}=await import('../commands/create/paper2plugin/python-entries.ts')
  const {intakeHash}=await import('../core/shared/fs-lock.ts')
  const {pythonArtifact,pythonSource,planGeneratedPython,prepareGeneratedPython}=await import('../commands/create/generated-python-install.ts')
  const dataset={configRef:'SAMPLE_ROWS_DIR',type:'dataset',required:true,name:'Example data'}
  const source=['from __future__ import annotations','import importlib.util','from pathlib import Path','import os',
    'from typing import Any','folder = Path(__file__).resolve().parent',
    'spec = importlib.util.spec_from_file_location("summary", folder / "counts.py")',
    'stats = importlib.util.module_from_spec(spec)','spec.loader.exec_module(stats)',
    'def driver(): return os.environ.get("SAMPLE_ROWS_DIR")',
    'def score(data: dict[str, Any], scale: float, offset: int, enabled: bool) -> float:',
    '    return scale * subtotal(data) + offset if enabled else 0',
    'def subtotal(values: dict[str, Any]):',
    '    return stats.count(values["pairs"], values["labels"])'].join('\n')
  const helper='from __future__ import annotations\n'+
    'def count(pairs: set[tuple[str, int]] | None, labels: frozenset[str]):\n'+
    '    return len(pairs or set()) + len(labels)\n'
  const entry=(await inspectPythonFiles({'app.py':source})).find(e=>e.name==='score')
  assert(entry)
  const projectFor=(text,lib)=>({entry:'app.py',root:'',missing:[],files:[
    {path:'app.py',sha256:intakeHash(text)},{path:'counts.py',sha256:intakeHash(lib)}]})
  const inspect=(text=source,lib=helper,project=projectFor(text,lib))=>inspectInputDataset(
    {...entry,sha256:intakeHash(text)},text,dataset,project,{'counts.py':lib})
  const inputDataset=await inspect()
  assert.deepEqual(inputDataset.functionLines,[11,13])
  assert.deepEqual(inputDataset.helpers,[{path:'counts.py',sha256:intakeHash(helper),functionLines:[2]}])
  assert.deepEqual(inputDataset.fields,[
    {argument:'data',key:'labels',collection:'frozenset',elements:['str'],nullable:false},
    {argument:'data',key:'pairs',collection:'set',elements:['str','int'],nullable:true}])
  const project=projectFor(source,helper)
  for(const invalid of [
    [source.replace('counts.py','../counts.py')],[source.replace('folder / "counts.py"','locate()')],
    [source.replace('exec_module(stats)','exec_module(other)')],[source+'\nstats=other'],
    [source.replace('scale *','driver() *')],[source.replace('    return stats.count','    values={}\n    return stats.count')],
    [source.replace('    return stats.count','    print(values)\n    return stats.count')],
    [source.replace('values["labels"]','values[key]')],[source.replace('values["labels"]','values["pairs"]')],
    [source,helper+'open("data")'],[source,helper.replace('len(labels)','len(open("file"))')],
    [source,helper.replace('len(labels)','len(__import__("sys").argv)')],
    [source,helper,{...project,missing:['local']}],[source,helper,{...project,startupGroups:[]}],
  ]) assert.equal(await inspect(...invalid),undefined)
  await assert.rejects(inspect(source,helper+'# modified',project),/does not match/)
  const bin=pythonBin(root,'',entry),spec={repository:root,revision:sha,directory:'',bin,python:entry,project,inputDataset}
  const artifact=b=>pythonArtifact({id:'cli:user/added/'+'1'.repeat(24),version:'2'.repeat(64),
    entry:{type:'cli',name:bin,source:{repository:root,revision:sha}},
    materials:[{source:'paper.json',content:JSON.stringify({...spec,inputDataset:b})},
      {source:'source.py',content:source},{source:'python-modules.json',content:JSON.stringify({'counts.py':helper})}]})
  const plan=async binding=>{
    const a=artifact(binding),opts={generatedPythonArtifact:a,dshHome:dir,type:'cli'}
    return prepareGeneratedPython(await planGeneratedPython(pythonSource(a),opts),opts)
  }
  const changed=structuredClone(inputDataset)
  changed.fields[0].nullable=true
  await assert.rejects(plan(changed),/not supported by the pinned function/)
  assert.throws(()=>artifact({...inputDataset,helpers:[]}),/missing Python dataset helper/)
  const {command,args}=await plan(inputDataset)
  const input={data:{pairs:[['a',1],['a',1]],labels:['a','a','b']},scale:0.5,offset:2,enabled:true}
  const call=patch=>spawnSync(command,[...args,'--json',JSON.stringify({...input,...patch})],{encoding:'utf8',timeout:10000})
  assert.equal(JSON.parse(call({}).stdout).result,3.5)
  assert.equal(JSON.parse(call({data:{...input.data,pairs:null}}).stdout).result,3)
  for(const invalid of [{scale:'1'},{scale:true},{enabled:1},{offset:true},{offset:0.25},{offset:2**53},
    {data:[]},{data:{labels:['a']}},{data:{pairs:[['a',true]],labels:['a']}},{data:{pairs:null,labels:null}},
    {data:{pairs:[['a',1,2]],labels:[]}}])assert.equal(call(invalid).status,2)
})

test('dataset arguments require an explicit revision and a fresh install with the original pinned source',async t=>{
  const dir=workspace(t)
  const {inputDatasetRevision}=await import('../commands/create/entry-add-auto.ts')
  const data={configRef:'SAGEMED_TEST_ROWS_DIRECTORY',type:'dataset',required:true,name:'Test rows'}
  const code='def score(rows: list[int], keys: set[int]) -> int:\n    return len(set(rows) & keys)\n'
  const initial=await autoPythonDraft(code,[data])
  const id=initial.draft.draftId,selection=data.configRef+'=rows,keys'
  await assert.rejects(inputDatasetRevision(initial.draft,'score',selection),/reviewed/)
  const first=cli(['create','build','--draft',id,'--accept',initial.review.digest,'--defer-unchecked'],2)
  assert.equal(first.graph.nodes[0].runStatus,'candidate')
  const view=cli(['create','review','--draft',id])
  assert.deepEqual(view.resourceReviews[0].inputDataset.arguments,['rows','keys'])
  const parent=view.draft
  const before=snapshotDigest(parent)
  for(const value of [data.configRef+'=rows','DIFFERENT_REF=rows,keys',data.configRef+'=keys,rows'])
    await assert.rejects(inputDatasetRevision(parent,'score',value),/binding requires/)
  for(const delta of [{trust:'formal'},{missingResources:['OTHER']},{actualRechecks:1}]){
    const modified=structuredClone(parent)
    Object.assign(modified.localInventory.installationChecks[0],delta)
    await assert.rejects(inputDatasetRevision(modified,'score',selection))
  }
  await assert.rejects(inputDatasetRevision({...parent,requirePythonChecks:true},'score',selection))
  const child=cli(['create','revise','--draft',id,'--target','score','--feedback','The caller supplies both collections.',
    '--dataset-inputs',selection],2)
  assert.equal(child.draft.status,'produced',child.draft.error)
  assert.equal(child.draft.parentDraftId,id)
  assert.notEqual(child.review.digest,initial.review.digest)
  assert.notEqual(child.outcomes[0].entryId,first.graph.nodes[0].entryId)
  assert.equal(child.draft.input.find(f=>f.filename==='score.source.py').content,code)
  assert.deepEqual(JSON.parse(child.draft.input.find(f=>f.filename==='score.paper.json').content).inputDataset,
    view.resourceReviews[0].inputDataset)
  assert.equal(snapshotDigest(cli(['create','review','--draft',id]).draft),before)
  const ready=cli(['create','build','--draft',child.draft.draftId,'--accept',child.review.digest])
  const key=ready.graph.nodes[0].entryId
  assert.equal(ready.graph.nodes[0].runStatus,'formal')
  assert.equal(cli(['install','verify',key,'--json']).ready,true)
  const old=read(join(dir,'inventory/index.json')).entries.find(e=>e.id===first.graph.nodes[0].entryId)
  assert.deepEqual(old.raw.requiredResources,[data])
  if(process.platform==='win32')return
  const bin=cli(['install',key,'--no-user-path','--allow-unreviewed','--json']).plan.details.shimPath
  const call=value=>spawnSync(bin,['--json',JSON.stringify(value)],{encoding:'utf8',timeout:10000})
  assert.equal(JSON.parse(call({rows:[1,2,2],keys:[2,3]}).stdout).result,1)
  assert.equal(call({rows:[1,2]}).status,2)
  assert.equal(call({rows:'one',keys:[1]}).status,2)
  assert.equal(call({rows:[1,2],keys:3}).status,2)
  assert.equal(call({rows:[1,2],keys:[true]}).status,2)
  assert.match(spawnSync(bin,['--help'],{encoding:'utf8'}).stdout.replace(/\s+/g,' '),/Supply Test rows in rows, keys/)
})

test('batch exports a single-file Python candidate, then retries the approved cases with an exact local grant',
  {skip:process.env.DSH_MED_TEST_CREATE_DSH!=='1'},async t=>{
  const tmp=workspace(t),out=join(tmp,'batch')
  const {env}=await scriptedDsh(tmp)
  const {capturePaper}=await import('../commands/create/paper2plugin/index.ts')
  const {exportPaperComponents}=await import('../../docs/examples/metaharness/paper-components.mjs')
  const {folder,save}=await import('../../docs/examples/metaharness/paper-batch-io.mjs')
  const article=join(tmp,'math.txt'),manifest=join(tmp,'papers.json'),approved=join(tmp,'approved.json')
  const dir=folder(out,1)
  mkdirSync(dir,{recursive:true})
  writeFileSync(article,'Return the sum of the integers x and y, including the case when x is zero. Source '+root+'.\\n')
  const text=await capturePaper(article)
  const source=await captureWebOrRepoSource(blob,remote(configuredPython))
  const input=parsePaperInput({materials:[text],deriveFromMaterials:true,targetType:'auto',linkedProbes:[source.repoProbe]})
  // Resume after planning. Author cases, validate twice and export through the real batch entry points.
  await save(join(dir,'generate.output.json'),await autoPythonDraft(input))
  await save(manifest,{items:[{number:1,artifact:{format:'text',path:'math.txt',sha256:text.sha256}}]})
  const local={...process.env,...env,P2C_PYTHON_CALLS:'1',P2C_SEQUENCE_POSITION:join(tmp,'cursor')}
  delete local.DSH_MED_PYTHON_GRANTS
  delete local.MATH_CALL_API_KEY
  const invoke=(stage,...args)=>{
    const r=spawnSync(process.execPath,['docs/examples/metaharness/paper-batch.mjs','--manifest',manifest,
      '--out',out,'--jobs','1','--stage',stage,...args],{encoding:'utf8',timeout:180000,env:local})
    assert.equal(r.status,0,r.stderr.slice(-510))
    return read(join(dir,stage+'.json'))
  }
  const output=async (name,expected)=>{
    const root=join(tmp,name)
    mkdirSync(root)
    const summary=await exportPaperComponents({batches:[out],out:root})
    assert.equal(summary.pythonVerification.formalWithCases,Number(expected))
    const policy=read(join(root,'policies/entry-qa-policy.json'))
    assert.deepEqual(Object.values(policy.records).map(r=>r.eligible),[expected])
    return read(join(root,'paper-components.json')).entries[0]
  }
  const g=invoke('generate','--python-cases')
  assert(g.approval && g.checks[0].sha256,g.checks[0]?.error)
  await save(approved,[g.approval])
  const validate=['validate','--approved',approved]
  assert.equal(invoke(...validate).endpoint.code,'E02')
  const first=await output('missing',false)
  assert.deepEqual(first.initial.pythonStartupConfigRefs,['MATH_CALL_API_KEY'])
  const quota=()=>read(join(out,'quota.json')).requests
  const count=quota()
  local.MATH_CALL_API_KEY='local-demo-fixture-private'
  local.DSH_MED_PYTHON_GRANTS=join(tmp,'grants.json')
  await save(local.DSH_MED_PYTHON_GRANTS,{schemaVersion:1,entries:[{entryId:first.entryId,version:first.version,
    envRefs:first.initial.pythonStartupConfigRefs}]})
  const retried=invoke(...validate,'--retry-failed','yes')
  assert.equal(retried.endpoint.code,'E04')
  assert.deepEqual(retried.approval,g.approval)
  assert.equal(quota(),count)
  const row=await output('accepted',true)
  assert.equal(row.entryId,first.entryId)
  assert.equal(row.version,first.version)
  assert.equal(row.installation.checksSha256,g.checks[0].policySha256)
  assert.deepEqual(row.installation.pythonGrantedRefs,['MATH_CALL_API_KEY'])
  assert(!JSON.stringify(row).includes(local.MATH_CALL_API_KEY))
})

test('auto Python checks bind both DSH derivations and preserve checked and deferred siblings on resume',
  {skip:process.env.DSH_MED_TEST_CREATE_DSH!=='1'},async t=>{
  const dir=workspace(t),{env}=await scriptedDsh(dir)
  const {prepareChecks,verifyCheckFiles,verifyPythonTargets}=await import('../../docs/examples/metaharness/paper-batch-checks.mjs')
  const view=await autoPythonDraft(py+'\n'+py.replace('def add(','def total('))
  assert.equal(view.draft.status,'produced',view.draft.error)
  assert.equal(view.outcomes.length,2)
  const base=['create','build','--draft',view.draft.draftId]
  const accept=[...base,'--accept',view.review.digest,'--defer-unchecked','--python-cases']
  const held=cli(accept,2)
  assert.equal(held.ready,false)
  assert.equal(held.components.filter(c=>c.status==='formal').length,0)
  const author=(...args)=>{
    const r=spawnSync(process.execPath,[resolve('dist/bin/sagemed-cli.js'),'create',...args,'--json'],{encoding:'utf8',timeout:100000,
      env:{...process.env,...env,P2C_PYTHON_CALLS:'1',P2C_SEQUENCE_POSITION:join(dir,'cursor')}})
    assert.equal(r.status,0,r.stderr.slice(-440)+' '+r.stdout.slice(-220))
    return JSON.parse(r.stdout)
  }
  const {checks}=await prepareChecks({},dir,author,view,assert.fail,true)
  assert.equal(checks.length,2)
  const [a,b]=checks
  verifyPythonTargets(view.draft,checks,true)
  assert.throws(()=>verifyPythonTargets(view.draft,[a],true),/incomplete/)
  assert.throws(()=>verifyPythonTargets(view.draft,[a,a],true),/duplicate/)
  assert.throws(()=>verifyPythonTargets(view.draft,checks,false),/unexpected/)
  assert.throws(()=>verifyPythonTargets(view.draft,[{...a,entryId:b.entryId},b],true),/target/)
  assert.throws(()=>verifyPythonTargets(view.draft,[{...a,mode:'task'},b],true),/incomplete/)
  assert(a.sha256 && b.sha256,checks.map(c=>c.error).join(','))
  const paths=await Promise.all(checks.map(row=>verifyCheckFiles(dir,row)))
  const changed=structuredClone(a)
  changed.sessions.at(-1).jsonSha256='0'.repeat(64)
  await assert.rejects(verifyCheckFiles(dir,changed),/derivations/)
  await assert.rejects(verifyCheckFiles(dir,{...a,sessions:[a.sessions[0],a.sessions[1],a.sessions[1]]}),/duplicate/)
  const args=i=>['--checks',checks[i].target+'='+paths[i]]
  const scope=cli([...accept,'--target',a.target,...args(0)],2)
  assert.equal(scope.draft.admissionTarget,a.target)
  assert.equal(scope.endpoint.code,'E03')
  assert.deepEqual(scope.graph.nodes.filter(n=>n.runStatus==='formal').map(n=>n.targetId),[a.target])
  assert.match(scope.admissions.find(r=>r.id===b.target).reason,/尚未复验/)
  const scopedResume=cli([...base,'--resume'],2)
  assert.equal(scopedResume.draft.admissionTarget,a.target)
  assert.equal(scopedResume.graph.nodes.find(n=>n.targetId===b.target).installationStatus,null)
  const some=cli([...accept,...args(0)],2)
  assert.equal(some.draft.admissionTarget,undefined)
  assert.equal(some.graph.nodes.filter(n=>n.runStatus==='formal').length,1)
  const replay=cli([...base,'--resume'],2)
  assert.equal(replay.graph.nodes.find(n=>n.entryId===a.entryId).pythonCheck.sha256,a.policySha256)
  assert.equal(replay.graph.nodes.find(n=>n.entryId===b.entryId).runStatus,'candidate')
  const all=cli([...accept,...args(0),...args(1)])
  assert.equal(all.ready,true)
  assert.deepEqual(all.pythonVerification,{formalWithCases:2,formalStartupOnly:0,failedCases:0})
  const repeated=cli([...base,'--resume'])
  for (const c of checks) {
    const node=repeated.graph.nodes.find(n=>n.entryId===c.entryId)
    assert.equal(node.runStatus,'formal')
    assert.equal(node.pythonCheck.sha256,c.policySha256)
  }
  writeFileSync(paths[0],JSON.stringify(read(paths[0]))+'\n')
  await assert.rejects(verifyCheckFiles(dir,a),/reviewed file changed/)
})

test('DSH-authored Python JSON checks run through create build, install verify and resume without rewriting the draft',
  {skip:process.env.DSH_MED_TEST_CREATE_DSH!=='1'},async t=>{
  const dir=workspace(t)
  const {env}=await scriptedDsh(dir)
  const source=await captureWebOrRepoSource(blob,remote(py.replace('    print("progress")','    "Return the sum of x and y."\n    # PRIVATE_IMPLEMENTATION_MARKER')))
  const input=parsePaperInput({materials:[source],targetType:'cli'})
  const view=await entryAddQueryCommand(['add'],new Map([['--paper-input',JSON.stringify(input)]]),false)
  const id=view.draft.draftId,out=join(dir,'expected.json')
  const command=['create','checks','--draft',id,'--out',out,'--json']
  const run=()=>spawnSync(process.execPath,[resolve('dist/bin/sagemed-cli.js'),...command],{encoding:'utf8',timeout:100000,
    env:{...process.env,...env,P2C_PYTHON_CALLS:'1',P2C_SEQUENCE_POSITION:join(dir,'cursor')}})
  const r=run()
  assert.equal(r.status,0,r.stderr.slice(-440)+' '+r.stdout.slice(-220))
  const result=JSON.parse(r.stdout)
  assert.deepEqual(result.buildArgs,['--checks',out])
  assert.deepEqual(result.sessions.map(s=>s.stage),['5-02-python','5-02-python-expected','5-02-python-expected'])
  assert.equal(new Set(result.sessions.map(s=>s.sessionId)).size,3)
  assert.deepEqual(read(out).cases.map(c=>c.expected),[7,2])
  assert.equal(result.policySha256,snapshotDigest(read(out)))
  assert.notEqual(run().status,0)
  const review=cli(['create','review','--draft',id])
  assert.equal(review.review.digest,view.review.digest)
  assert.equal(review.components[0].status,'candidate')
  const first=cli(['create','build','--draft',id,'--accept',view.review.digest,...result.buildArgs])
  const [node]=first.graph.nodes
  assert.equal(node.runStatus,'formal')
  assert.equal(node.pythonCheck.sha256,result.policySha256)
  assert.equal(read(first.installation.file).entries[0].config.checksSha256,result.policySha256)
  assert.equal(cli(['install','verify',node.entryId,'--json']).checks[0].pythonCheck.passed,true)
  const replay=cli(['create','build','--draft',id,'--resume'])
  assert.equal(replay.graph.nodes[0].pythonCheck.passed,true)
  assert.equal(replay.graph.nodes[0].pythonCheck.sha256,result.policySha256)
})

test('class inputs, frozen case failures, and resume use the same reviewed installation and preserve prior evidence',async t=>{
  const dir=workspace(t)
  const isolated=process.env.DSH_MED_PYTHON_PROBE_SANDBOX==='bwrap'
  const sideEffect=join(dir,'constructed')
  const source=[
    'class Multiplier:',
    '    def __init__(self, factor:int):',
    '        open('+JSON.stringify(isolated?'constructed':sideEffect)+',"w").close()',
    '        self.factor=factor',
    '    def scale(self, x:int)->int: return self.factor*x',
  ].join('\n')
  const material=await captureWebOrRepoSource(blob,remote(source))
  const input=parsePaperInput({materials:[material],targetType:'cli'})
  const view=await entryAddQueryCommand(['Multiplier.scale'],new Map([['--paper-input',JSON.stringify(input)]]),false)
  const id=view.draft.draftId
  assert.equal(existsSync(sideEffect),false)
  const resume=['create','build','--draft',id,'--resume']
  const early=spawnSync(process.execPath,[resolve('dist/bin/sagemed-cli.js'),...resume,'--json'],{encoding:'utf8'})
  assert.notEqual(early.status,0)
  const file=join(dir,'cases.json')
  const freeze=expected=>writeFileSync(file,JSON.stringify({schemaVersion:1,cases:[
    {input:{init:{factor:3},args:{x:4}},expected},{input:{init:{factor:0},args:{x:3}},expected:0}]}))
  freeze(13)
  const build=['create','build','--draft',id,'--accept',view.review.digest,'--checks',file]
  const failed=cli(build,2)
  assert.equal(failed.endpoint.code,'E02')
  assert.equal(failed.graph.nodes[0].pythonCheck.passed,false)
  assert.equal(failed.pythonVerification.failedCases,1)
  assert.deepEqual(failed.nextActions.find(a=>a.action==='review-checks').args,
    ['create','checks','--draft',id,'--out','cases.reviewed.json'])
  assert(!failed.nextActions.some(a=>a.action==='accept-with-repair'))
  assert.equal(failed.graph.nodes[0].installationStatus,'candidate')
  assert.equal(existsSync(sideEffect),!isolated)
  const entry=failed.graph.nodes[0].entryId
  freeze(12)
  const retry=cli(['install','verify',entry,'--json'],2)
  assert.equal(retry.checks[0].pythonCheck.passed,false)
  const passed=cli(['install','verify',entry,'--checks',file,'--json'])
  assert.equal(passed.checks[0].pythonCheck.cases.length,2)
  const before=cli(['create','review','--draft',id,'--graph'])
  assert.deepEqual(before.resumeArgs,resume)
  const result=cli(resume)
  assert.equal(result.endpoint.code,'E04')
  assert.equal(result.draft.buildHistory[0].endpoint,'E02')
  assert.equal(result.graph.nodes[0].version,failed.graph.nodes[0].version)
  assert.equal(result.graph.nodes[0].pythonCheck.passed,true)
  assert.deepEqual(result.graph.interfaces.interfaces[0].inputs.map(i=>i.path),['/init/factor','/args/x'])
  const tampered=structuredClone(result.graph)
  tampered.nodes[0].pythonCheck.cases[0].actualSha256='1'.repeat(64)
  assert.throws(()=>assertPaperGraph(tampered),/inconsistent Python verification/)
  const pinned=join(dir,'inventory/checks',entry.split('/').at(-1),'python-cases-'+result.graph.nodes[0].version+'.json')
  rmSync(pinned)
  const missing=cli(['install','verify',entry,'--json'],2)
  assert.match(missing.checks[0].check.reason,/Python checks missing/)
})

test('a real offline wheel unblocks the reviewed Python artifact only with matching install and resume reports',
  {skip:process.env.DSH_MED_TEST_PAPER_WHEELS!=='1'},async t=>{
  const dir=workspace(t),prev=process.env.DSH_MED_PYTHON_WHEEL_LOCK
  delete process.env.DSH_MED_PYTHON_WHEEL_LOCK
  t.after(()=>{if (prev===undefined) delete process.env.DSH_MED_PYTHON_WHEEL_LOCK
    else process.env.DSH_MED_PYTHON_WHEEL_LOCK=prev})
  const {applyRecheck}=await import('../../docs/examples/metaharness/paper-components.mjs')
  const {wheelLock}=await import('../commands/create/python-wheels.js')
  const {hash}=await import('../../docs/examples/metaharness/paper-batch-io.mjs')
  const data=await project({...modules,[entry]:'import paper_wheel_fixture\n'+modules[entry],
    'requirements.txt':'paper-wheel-fixture==1.0.0\n'})
  const first=await build(data,2)
  const n=first.graph.nodes[0],id=n.entryId
  assert.deepEqual(n.missingPythonModules,['paper_wheel_fixture'])
  assert.equal(n.runStatus,'candidate')
  const filename='paper_wheel_fixture-1.0.0-py3-none-any.whl'
  const wheel=join(dir,filename)
  const zip=spawnSync(pythonExecutable(),['-I','-S','-c',[
    'import zipfile, sys',
    'with zipfile.ZipFile(sys.argv[1], "w") as z:',
    '    root = "paper_wheel_fixture-1.0.0.dist-info/"',
    '    z.writestr("paper_wheel_fixture.py", "value = 2\\n")',
    '    z.writestr(root+"WHEEL", "Wheel-Version: 1.0\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n")',
    '    z.writestr(root+"METADATA", "Metadata-Version: 2.1\\nName: paper-wheel-fixture\\nVersion: 1.0.0\\n")',
    '    z.writestr(root+"RECORD", "".join(p+",,\\n" for p in z.namelist()+[root+"RECORD"]))',
  ].join('\n'),wheel],{encoding:'utf8'})
  assert.equal(zip.status,0,zip.stderr)
  const path=join(dir,'wheel-digests')
  writeFileSync(path,hash(readFileSync(wheel))+'  '+filename+'\n')
  process.env.DSH_MED_PYTHON_WHEEL_LOCK=path
  const lock=await wheelLock(path)
  const inventoryHashes=()=>['inventory','formal'].map(folder=>{
    const path=join(dir,folder,'index.json')
    return existsSync(path)?hash(readFileSync(path)):null
  })
  const before=inventoryHashes()
  if (process.platform==='linux') {
    const out=join(dir,'sandbox')
    const attempt=spawnSync(process.execPath,[resolve('docs/examples/metaharness/paper-recheck.mjs'),
      '--draft',first.graph.draftId,'--entry',id,'--out',out],{encoding:'utf8',timeout:140000})
    assert.equal(attempt.status,0,attempt.stderr?.slice(-1000))
    assert.deepEqual(JSON.parse(attempt.stdout),{draft:first.graph.draftId,checked:1,formal:1,candidate:0,candidates:[]})
    assert.deepEqual(inventoryHashes(),before)
    const report=read(join(out,'verify.json')).checks[0].check
    assert.equal(report.status,'passed')
    assert.equal(read(join(out,'reports',report.reportSha256+'.json')).attemptedWheelLockSha256,lock.digest)
    const base=read(join(out,'reports',report.reportSha256+'.json')).outcome.plan.details.pythonCheckBaseSha256
    assert.match(base,/^[a-f0-9]{64}$/)
    const evidence=read(join(out,'resume.json')).graph.nodes[0].reportSha256
    assert.equal(read(join(out,'reports',evidence+'.json')).outcome.plan.details.pythonCheckBaseSha256,base)
    assert(!existsSync(join(out,'bases')))
    assert.equal(read(join(out,'resume.json')).graph.nodes[0].runStatus,'formal')
    assert.equal(hash(readFileSync(join(out,'wheel-digests'))),lock.digest)
    const manifest=read(join(out,'paper-install.json'))
    assert.equal(manifest.entries.length,1)
    assertPaperInstall(manifest)
    const changed=structuredClone(manifest)
    changed.entries[0].config.privatePath='/not-allowed'
    assert.throws(()=>assertPaperInstall(changed),/invalid paper installation/)
    const {digest:ignored,...incomplete}=structuredClone(manifest)
    incomplete.wheelLocks={}
    assert.throws(()=>assertPaperInstall({...incomplete,digest:snapshotDigest(incomplete)}),/wheel lock/)
    const config=manifest.entries[0].config
    assert.equal(config.wheelLockSha256,lock.digest)
    assert.equal(hash(readFileSync(join(out,'receipts',config.receiptSha256+'.json'))),config.receiptSha256)
  }
  const verification=cli(['install','verify',id,'--json'])
  assert.equal(verification.checks[0].check.status,'passed')
  assert.equal(verification.checks[0].attemptedWheelLockSha256,lock.digest)
  const resumed=cli(['create','build','--draft',first.graph.draftId,'--resume','--json'])
  assert.equal(resumed.graph.nodes[0].runStatus,'formal')
  mkdirSync(join(dir,'reports'))
  const record=read(join(dir,'inventory/index.json')).entries.find(e=>e.id===id)
  for (const c of [verification.checks[0].check,record.installationCheck]) {
    writeFileSync(join(dir,'reports',c.reportSha256+'.json'),readFileSync(join(dir,'inventory',c.report)))
  }
  const row={type:'cli',entryId:id,targetId:n.targetId,draftId:first.graph.draftId,reviewDigest:first.graph.reviewDigest,
    version:n.version,status:'candidate',initial:{status:'candidate',installationStatus:'candidate',
      missingPythonModules:n.missingPythonModules,reportSha256:n.reportSha256}}
  const index=new Map([[id,row]])
  // A repair can select different locks for entries of the same paper.
  // Validate the archived lock itself, even when the live cache is present.
  const {archiveRecheck}=await import('../../docs/examples/metaharness/paper-recheck.mjs')
  const archiveDir=join(dir,'auto')
  mkdirSync(archiveDir)
  const archive=await archiveRecheck(archiveDir,join(dir,'inventory'),join(dir,'formal'),resumed,verification)
  const savedLock=join(archiveDir,'locks',lock.digest)
  assert.equal(hash(readFileSync(savedLock)),lock.digest)
  const rechecked=structuredClone(index)
  const selected=await applyRecheck(rechecked,resumed,verification,undefined,archiveDir,{archive})
  assert.deepEqual(selected.get(lock.digest),archive.wheelLocks[lock.digest])
  assert.equal(rechecked.get(id).installation.wheelLockSha256,lock.digest)
  writeFileSync(savedLock,hash(readFileSync(wheel))+'  wheels/'+filename+'\n')
  await assert.rejects(applyRecheck(index,resumed,verification,undefined,archiveDir,{archive}),/archived Python lock changed/)
  assert.equal(row.status,'candidate')
  const check=(result=resumed,v=verification,l=lock)=>applyRecheck(index,result,v,l,dir)
  const version=structuredClone(verification)
  version.checks[0].check.entryVersion='0'.repeat(64)
  await assert.rejects(check(resumed,version),/version changed/)
  await assert.rejects(check({...resumed,graph:{...resumed.graph,digest:'0'.repeat(64)}}),/graph snapshot changed/)
  await assert.rejects(check({...resumed,draft:{...resumed.draft,draftId:'different'}}),/draft or review changed/)
  const failed=structuredClone(verification)
  failed.checks[0].check.status='failed'
  await assert.rejects(check(resumed,failed),/inconsistent verification result/)
  const evidence=join(dir,'reports',verification.checks[0].check.reportSha256+'.json')
  const bytes=readFileSync(evidence)
  writeFileSync(evidence,'{}')
  await assert.rejects(check(),/installation report changed/)
  writeFileSync(evidence,bytes)
  await assert.rejects(check(resumed,{...verification,interrupted:[id]}),/incomplete verification/)
  // A sibling without declared packages must not inherit the batch lock.
  // Refuse a report that still claims dependency hashes in that case.
  const noPackages=structuredClone(resumed)
  delete noPackages.graph.nodes[0].pythonProject.dependencies
  const {digest:ignoredDigest,...withoutDependencies}=noPackages.graph
  noPackages.graph.digest=snapshotDigest(withoutDependencies)
  await assert.rejects(check(noPackages),/unexpected packages on a standard-library entry/)
  const different=structuredClone(lock)
  different.wheels[0].sha256='f'.repeat(64)
  await assert.rejects(check(resumed,verification,different),/wheel checksums changed/)
  assert.equal(row.status,'candidate')
  const pending=structuredClone(resumed)
  pending.graph.nodes[0].runStatus='candidate'
  pending.components[0].status='candidate'
  pending.graph.readyForReview=false
  pending.graph.reviewGaps=['incomplete-delivery']
  const {digest,...body}=pending.graph
  pending.graph.digest=snapshotDigest(body)
  const trial=structuredClone(index)
  await applyRecheck(trial,pending,verification,lock,dir)
  assert.equal(trial.get(id).status,'candidate')
  await check()
  assert.equal(row.status,'formal')
  assert.equal(row.initial.status,'candidate')
  assert.equal(row.recheck.graphDigest,resumed.graph.digest)
  assert.equal(row.recheck.lockSha256,lock.digest)
  assert.equal(row.installation.wheelLockSha256,lock.digest)
  assert.equal(row.installation.reportSha256,row.recheck.reportSha256)
  await assert.rejects(check(),/duplicate or ineligible/)

  // A failed startup has no successful plan or receipt to recover the
  // selected lock from. The failure report must still identify the attempt.
  const failure=await build("import paper_wheel_fixture\nopen('absent/input.json')\n"+py,2)
  const [failedEntry]=failure.draft.localInventory.installationChecks
  const failureReport=read(join(dir,'inventory',failedEntry.check.report))
  assert.equal(failureReport.status,'failed')
  assert.match(failureReport.reason,/按相对路径读取输入/)
  assert.equal(failureReport.attemptedWheelLockSha256,lock.digest)
  assert.equal(failedEntry.attemptedWheelLockSha256,lock.digest)
  assert.ok(!JSON.stringify(failureReport).includes(path))
  const noDeps=await build(py)
  const [bare]=noDeps.draft.localInventory.installationChecks
  assert.equal(bare.attemptedWheelLockSha256,undefined)
  assert.equal(read(join(dir,'inventory',bare.check.report)).attemptedWheelLockSha256,undefined)
})

async function reviewedStore(t, withChoices=false) {
  const dir=workspace(t)
  if (withChoices) {
    const {env}=await scriptedDsh(dir)
    // Keep the synthetic lock order deterministic. Even a first-choice
    // proposal has to come through an independent DSH session.
    const patch={...env,P2C_SEQUENCE_POSITION:join(dir,'cursor'),SYNTHETIC_REPLY:'{"choice":1}',
      SYNTHETIC_SEQUENCE:undefined,DSH_MED_OFFLINE:undefined}
    delete patch.DSH_HOME // workspace() owns this variable.
    for (const [key,value] of Object.entries(patch)) {
      const prior=process.env[key]
      if (value===undefined) delete process.env[key];else process.env[key]=value
      t.after(()=>{if (prior===undefined) delete process.env[key];else process.env[key]=prior})
    }
  }
  const store=join(dir,'sets')
  const {hash}=await import('../../docs/examples/metaharness/paper-batch-io.mjs')
  for (const k of ['DSH_MED_PYTHON_WHEEL_STORE','DSH_MED_PYTHON_WHEEL_LOCK','DSH_MED_PYTHON_WHEEL_FETCH']) {
    const prior=process.env[k]
    delete process.env[k]
    t.after(()=>{if (prior===undefined) delete process.env[k];else process.env[k]=prior})
  }
  const bundle=(label,packages)=>{
    const folder=join(store,label)
    mkdirSync(folder,{recursive:true})
    const locks=[]
    for (const [name,version,code,requires=""] of packages) {
      const filename=name+'-'+version+'-py3-none-any.whl'
      const file=join(folder,filename)
      const result=spawnSync(pythonExecutable(),['-I','-S','-c',[
        'import json,zipfile,sys','file,name,v,src,requires=sys.argv[1:]',
        'with zipfile.ZipFile(file,"w") as z:',
        '    root=name+"-"+v+".dist-info/"',
        '    src=json.loads(src)',
        '    if isinstance(src,str): z.writestr(name+".py",src)',
        '    else:',
        '        for part,body in src.items(): z.writestr(name+"/"+part,body)',
        '    z.writestr(root+"WHEEL","Wheel-Version: 1.0\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n")',
        '    z.writestr(root+"METADATA","Metadata-Version: 2.1\\nName: "+name.replace("_","-")+"\\nVersion: "+v+"\\n"+requires)',
        '    z.writestr(root+"RECORD","".join(p+",,\\n" for p in z.namelist()+[root+"RECORD"]))',
      ].join('\n'),file,name,version,JSON.stringify(code),requires],{encoding:'utf8'})
      assert.equal(result.status,0,result.stderr)
      locks.push(hash(readFileSync(file))+'  '+filename+'\n')
    }
    const bytes=locks.join('')
    writeFileSync(join(folder,'wheel-digests'),bytes)
    return hash(bytes)
  }
  return {dir,store,bundle}
}

test('automatic repair uses the same budget, follows new imports and replays the pinned successful environment',
  {skip:process.env.DSH_MED_TEST_PAPER_WHEELS!=='1'},async t=>{
  const {dir,store,bundle}=await reviewedStore(t,true)
  const top=['paper_main_dep','1.0.0','import paper_indirect_dep\n']
  bundle('incompatible',[['paper_main_dep','2.0.0','raise SystemExit("incorrect version")']])
  const minimal=bundle('minimal',[top])
  const complete=bundle('complete',[top,['paper_indirect_dep','1.0.0','value=1\n']])
  const source=await project({...modules,[entry]:'import paper_main_dep\n'+modules[entry],
    'requirements.txt':'paper-main-dep==1.0.0\n'})
  const first=await build(source,2)
  const id=first.graph.nodes[0].entryId, draft=first.graph.draftId
  assert.equal(read(first.installation.file).entries.length,0)
  const suggestion=first.nextActions.find(a=>a.action==='accept-with-repair')
  assert.match(suggestion.description,/DSH Profile.*DSH_MED_PYTHON_WHEEL_STORE/)
  assert.deepEqual(suggestion.args,['create','build','--draft',draft,'--resume','--repair'])
  process.env.DSH_MED_PYTHON_WHEEL_STORE=store
  const empty=join(dir,'empty')
  mkdirSync(join(empty,'unavailable'),{recursive:true})
  writeFileSync(join(empty,'unavailable','wheel-digests'),'a'.repeat(64)+'  paper_main_dep-1.0.0-py3-none-any.whl\n')
  const plain=spawnSync(process.execPath,[resolve('dist/bin/sagemed-cli.js'),'install','repair','run',id],
    {encoding:'utf8',env:{...process.env,DSH_MED_PYTHON_WHEEL_STORE:empty}})
  assert.equal(plain.status,2)
  assert.match(plain.stdout,/rechecks=0\/10/)
  assert.match(plain.stdout,/没有新的已审阅组合.*paper_main_dep.*paper-main-dep==1\.0\.0/)
  assert.match(plain.stdout,/缺少本地 wheel 文件 1 组/)
  assert.ok(!plain.stdout.includes(empty))
  process.env.DSH_MED_OFFLINE='1'
  const offline=cli(['install','repair','run',id,'--max-rounds','1','--json'],2).checks[0]
  assert.equal(offline.actualRechecks,0)
  assert.equal(offline.repairHistory[0].by,'unavailable')
  assert.equal(offline.repairHistory[0].to,undefined)
  assert.equal(offline.repairHistory[0].selectedChoice,undefined)
  delete process.env.DSH_MED_OFFLINE
  const capped=cli(['install','repair','run',id,'--max-rounds','1','--json'],2).checks[0]
  assert.equal(capped.repairHistory[0].by,'model')
  assert.equal(capped.repairHistory[0].sessions[0].model,'deepseek-fixture')
  assert.equal(capped.actualRechecks,1)
  assert.equal(capped.trust,'candidate')
  assert.deepEqual(capped.missingPythonModules,['paper_indirect_dep'])
  assert.equal(capped.attempts[1].lockSha256,minimal)
  const unrelated=join(dir,'inventory','checks',id.split('/').at(-1),'11111111-1111-4111-8111-111111111111')
  mkdirSync(unrelated,{recursive:true})
  writeFileSync(join(unrelated,'result.json'),JSON.stringify({
    ...read(join(dir,'inventory',capped.check.report)),
    entryVersion:'f'.repeat(64),missingPythonModules:['unrelated_module']
  }))
  const result=cli(['create','build','--draft',draft,'--resume','--repair','--json'])
  const check=result.draft.localInventory.installationChecks[0]
  assert.equal(check.actualRechecks,1)
  assert.deepEqual(check.attempts.slice(1).map(a=>a.lockSha256),[complete])
  assert.deepEqual(check.repairHistory.map(h=>[h.choices,h.by,h.sessions.length]),[[1,'model',1]])
  assert.ok(check.repairHistory[0].previousInstallations.some(row=>
    row.reportSha256===capped.check.reportSha256 && row.lockSha256===minimal &&
    row.issue.kind==='missing-module' && row.issue.module==='paper_indirect_dep'))
  assert.ok(!check.repairHistory[0].previousInstallations.some(row=>row.issue.module==='unrelated_module'))
  for (const h of check.repairHistory) {
    assert.equal(h.selectedChoice,1)
    assert.equal(h.sessions.at(-1).jsonSha256,snapshotDigest({choice:h.selectedChoice}))
    assert.equal(h.sessions.at(-1).stage,'5-05-environment')
    assert.equal(h.choiceDigests[h.selectedChoice-1],h.to)
  }
  assert.equal(result.ready,true)
  assert.equal(result.review.digest,first.review.digest)
  const {digest,...body}=read(result.installation.file)
  assert.equal(digest,snapshotDigest(body))
  assert.equal(body.entries[0].config.wheelLockSha256,complete)
  assert.ok(body.entries[0].config.pythonRuntime.startsWith('3.'))
  assert.equal(Object.keys(body.wheelLocks[complete]).length,2)
  assert.ok(!JSON.stringify(body).includes(dir))
  delete process.env.DSH_MED_PYTHON_WHEEL_STORE
  rmSync(store,{recursive:true})
  const replay=cli(['install','verify',id,'--json']).checks[0]
  assert.equal(replay.trust,'formal')
  assert.notEqual(replay.check.reportSha256,check.check.reportSha256)
  const installed=cli(['install',id,'--no-user-path','--allow-unreviewed','--json'])
  assert.equal(installed.plan.details.pythonWheelLockSha256,complete)
  assert.equal(installed.plan.details.pythonCheckBaseSha256,undefined)
  const cache=join(dir,'inventory','python-wheels',complete)
  writeFileSync(join(cache,'paper_indirect_dep-1.0.0-py3-none-any.whl'),'altered')
  const changed=cli(['install','verify',id,'--json'],2).checks[0]
  assert.equal(changed.trust,'candidate')
  assert.match(changed.check.reason,/SHA-256 mismatch/)
})

test('recorded sources restore a reviewed environment after removing all wheel bytes, including an import alias',
  {skip:process.env.DSH_MED_TEST_PAPER_WHEELS!=='1'},async t=>{
  const {dir,store,bundle}=await reviewedStore(t,true)
  const {matchingLocks,reviewedLocks}=await import('../commands/create/python-wheel-recovery.ts')
  const {intakeHash}=await import('../core/shared/fs-lock.ts')
  const digest=bundle('initial',[['paper_frozen','1.0.0','ok=2\n']])
  const filename='paper_frozen-1.0.0-py3-none-any.whl'
  const body=readFileSync(join(store,'initial',filename))
  writeFileSync(join(store,digest+'.txt'),readFileSync(join(store,'initial','wheel-digests')))
  rmSync(join(store,'initial'),{recursive:true})
  const url='https://files.pythonhosted.org/packages/ab/cd/'+'c'.repeat(60)+'/'+filename
  const record={filename,url,sha256:intakeHash(body),bytes:body.length,imports:['paper_alias','paper_frozen']}
  const registry=join(store,'wheel-sources.json')
  const manifest=rows=>writeFileSync(registry,JSON.stringify({schemaVersion:1,wheels:rows}))
  const locks=await reviewedLocks(store)
  const find=async(allow)=>matchingLocks(locks,[],['paper_alias'],[],allow)
  const source=await project({...modules,[entry]:'import paper_frozen\n'+modules[entry]})
  const first=await build(source,2)
  const id=first.graph.nodes[0].entryId
  process.env.DSH_MED_PYTHON_WHEEL_STORE=store
  process.env.DSH_MED_PYTHON_WHEEL_FETCH='recorded'
  assert.equal((await find(true)).excluded.files,1)
  manifest([{...record,sha256:'a'.repeat(64)}])
  await assert.rejects(find(true),/changed wheel source/)
  manifest([record])
  assert.equal((await find(false)).excluded.files,1)
  assert.deepEqual((await find(true)).matches.map(q=>q.digest),[digest])

  // Stub only the HTTPS transport in child processes. The wheel is still
  // verified, installed with pip, started, re-verified and finally installed.
  for (const k of ['HTTPS_PROXY','HTTP_PROXY','https_proxy','http_proxy','DSH_MED_OFFLINE']) {
    const prior=process.env[k]
    delete process.env[k]
    t.after(()=>{if (prior===undefined) delete process.env[k];else process.env[k]=prior})
  }
  const stub=join(dir,'fetch.mjs'),calls=join(dir,'calls')
  writeFileSync(stub,[
    'import {appendFileSync} from "node:fs"',
    'const model=globalThis.fetch',
    'globalThis.fetch=async (u,opts)=>{',
    ' if(u!=='+JSON.stringify(url)+')return model(u,opts)',
    ' if(opts.redirect!=="error") throw Error("unexpected redirect")',
    ' appendFileSync('+JSON.stringify(calls)+',"1")',
    ' return new Response(Buffer.from('+JSON.stringify(body.toString('base64'))+',"base64"))',
    '}',
  ].join('\n'))
  const {pathToFileURL}=await import('node:url')
  process.env.NODE_OPTIONS+=' --import='+pathToFileURL(stub).href
  process.env.DSH_MED_OFFLINE='1'
  assert.equal(cli(['install','repair','run',id,'--json'],2).checks[0].actualRechecks,0)
  assert.ok(!existsSync(calls))
  delete process.env.DSH_MED_OFFLINE
  const repaired=cli(['install','repair','run',id,'--json']).checks[0]
  assert.equal(repaired.trust,'formal')
  assert.equal(repaired.attemptedWheelLockSha256,digest)
  assert.equal(repaired.repairHistory[0].by,'model')
  assert.equal(repaired.repairHistory[0].choices,1)
  assert.equal(repaired.repairHistory[0].sessions[0].model,'deepseek-fixture')
  const cached=join(dir,'inventory','python-wheels',digest)
  assert.equal(intakeHash(readFileSync(join(cached,'wheel-digests'))),digest)
  assert.ok(!existsSync(join(cached,filename)))
  assert.equal(cli(['install','verify',id,'--json']).checks[0].trust,'formal')
  const installed=cli(['install',id,'--no-user-path','--allow-unreviewed','--json'])
  assert.equal(installed.plan.details.pythonWheelLockSha256,digest)
  assert.ok(readFileSync(calls,'utf8').length>=3)
  assert.ok(!existsSync(join(cached,filename)))
})

test('a missing import discovered only by fixed cases can recover from a pip check conflict',
  {skip:process.env.DSH_MED_TEST_PAPER_WHEELS!=='1'},async t=>{
  const {dir,store,bundle}=await reviewedStore(t,true)
  const lazy=['paper_lazy_dep','1.0.0','value=7\n','Requires-Dist: paper-indirect-dep == 1.0.0\n']
  const incomplete=bundle('incomplete',[lazy])
  const full=bundle('full',[lazy,['paper_indirect_dep','1.0.0','value=1\n']])
  const material=await project({...modules,[entry]:modules[entry].replace('    return combine','    import paper_lazy_dep\n    return combine'),
    'requirements.txt':'paper-lazy-dep==1.0.0\n'})
  const input=parsePaperInput({materials:[material],targetType:'cli'})
  const view=await entryAddQueryCommand(['add'],new Map([['--paper-input',JSON.stringify(input)]]),false)
  const file=join(dir,'frozen.json')
  writeFileSync(file,JSON.stringify({schemaVersion:1,cases:[{input:{x:3,y:4},expected:7}]}))
  process.env.DSH_MED_PYTHON_WHEEL_STORE=store
  const out=cli(['create','build','--draft',view.draft.draftId,'--accept',view.review.digest,'--checks',file,'--repair','--json'])
  const check=out.draft.localInventory.installationChecks[0]
  assert.deepEqual(check.attempts[0].missing,['paper_lazy_dep'])
  assert.deepEqual(check.attempts.slice(1).map(a=>a.lockSha256),[incomplete,full])
  assert.match(check.failures[1],/pip check/)
  assert.deepEqual(check.repairHistory[1].issue,{kind:'pip-check',conflicts:[
    {owner:'paper-lazy-dep==1.0.0',required:'paper-indirect-dep',installed:null}]})
  assert.equal(check.actualRechecks,2)
  assert.equal(check.pythonCheck.passed,true)
  assert.equal(read(out.installation.file).entries[0].config.checksSha256,check.pythonCheck.sha256)
})

test('pip feedback retains bounded version facts and drops arbitrary diagnostics',async()=>{
  const {pipConflicts}=await import('../commands/create/python-wheels.ts')
  const missing='pkg 1.2.3 requires absent, which is not installed.'
  const invalid=['untrusted text','pkg 1.2.3 requires /private/data, which is not installed.',
    'pkg 1.2.3 has requirement abc>2, but you have def 1.',
    'pkg 1.2.3 has requirement abc@https://invalid, but you have abc 1.',
    'sk-secret 1.2.3 requires abc, which is not installed.']
  assert.deepEqual(pipConflicts([missing,...invalid,
    'pkg 1.0 has requirement demo-api<3,>=2.1, but you have demo_api 1.0+cpu.'].join('\r\n')),[
      {owner:'pkg==1.2.3',required:'absent',installed:null},
      {owner:'pkg==1.0',required:'demo-api<3,>=2.1',installed:'demo_api==1.0+cpu'}])
  assert.equal(pipConflicts(Array(10).fill(missing).join('\n')).length,8)
})

test('verified wheel hints cross sibling modules only in the same frozen project',async()=>{
  const {pythonEnvironmentKey:key}=await import('../commands/create/python-install-feedback.ts')
  const base={repository:root,revision:sha,directory:'library',project:{root:'library/src',entry:'a.py'}}
  assert.equal(key(base),key({...base,project:{...base.project,entry:'b.py',files:[],dependencies:[{module:'math'}]}}))
  for (const change of [{repository:root+'2'},{revision:'c'.repeat(40)},{directory:''},{project:{root:'library'}}])
    assert.notEqual(key(base),key({...base,...change}))
})

test('installation feedback names the exact metadata version independently of the bounded package diff',async()=>{
  const {chooseEnvironment}=await import('../commands/create/python-install-feedback.ts')
  const {distributionRelease,wheelRelease}=await import('../commands/create/python-wheels.ts')
  const files=['org-1.0-py3-none-any.whl','org_tools-2.1-py3-none-any.whl']
  assert.equal(distributionRelease('org.Tools',files),'2.1')
  assert.equal(wheelRelease('org.Tools',files),'1.0')
  assert.equal(distributionRelease('org.Tools',[...files,...files]),undefined)
  const names=[...Array.from({length:128},(_,i)=>'pkg'+i+'-1.0-py3-none-any.whl'),...files]
  const lock={digest:'b'.repeat(64),wheels:names.map(name=>({name}))}
  const ctx={issue:{kind:'missing-distribution',distribution:'org.Tools'},required:[],dependencies:[],prior:[],locks:[lock]}
  const result=await chooseEnvironment(ctx,[lock],false,async prompt=>{
    const facts=JSON.parse(prompt.split('\n')[1])
    assert.deepEqual(facts.issue,ctx.issue)
    assert.equal(facts.choices[0].metadataVersion,'2.1')
    assert.equal(facts.choices[0].addedOrChanged.length,128)
    assert.match(prompt,/missing-distribution 表示/)
    return {choice:1}
  })
  assert.equal(result.lock,lock)
})

test('only an explicit module attribute error exposes its API to environment review',async()=>{
  const {pythonImportFailure,IncompatiblePythonImport}=await import('../commands/create/generated-python-install.ts')
  const {pythonIssue}=await import('../commands/create/python-install-feedback.ts')
  const line="AttributeError: module 'framework.sub' has no attribute 'register'"
  const api=pythonImportFailure("/private/script.py\n"+line+". Did you mean: '_register'?")
  assert.deepEqual(api,{module:'framework.sub',symbol:'register',access:'attribute'})
  assert.deepEqual(pythonIssue({failedImport:api}),{kind:'import-api',...api})
  assert.match(new IncompatiblePythonImport(api,'failure').message,/framework\.sub 缺少属性 register/)
  assert.deepEqual(pythonImportFailure(line),api)
  for (const other of [line+'\nValueError: later',line+' /private/path',line.replace('framework.sub','../module'),
      line.replace('register','x'.repeat(121)),line.replace('module ','partially initialized module '),
      line.replace("module 'framework.sub'","'framework.sub' object")])
    assert.equal(pythonImportFailure(other),undefined)
})

test('installation feedback can choose only an untried environment and keeps sources and paths local',async()=>{
  const {chooseEnvironment}=await import('../commands/create/python-install-feedback.ts')
  const {pythonImportFailure}=await import('../commands/create/generated-python-install.ts')
  assert.equal(pythonImportFailure("ImportError: cannot import name 'use' from 'demo'\nValueError: x"),undefined)
  assert.equal(pythonImportFailure("ImportError: cannot import name 'use' from partially initialized module 'demo' (circular import)"),undefined)
  assert.equal(pythonImportFailure("ImportError: cannot import name 'use' from 'demo; true'"),undefined)
  const failed=pythonImportFailure("private-data\nImportError: cannot import name 'use' from 'demo.api' (/home/private_data/api.py)\n")
  assert.deepEqual(failed,{module:'demo.api',symbol:'use'})
  const suggestion="ImportError: cannot import name 'use' from 'demo.api' (/private/code.py). Did you mean: 'uses'?"
  assert.deepEqual(pythonImportFailure(suggestion),failed)
  assert.equal(pythonImportFailure(suggestion+' other'),undefined)
  assert.equal(pythonImportFailure(suggestion.replace('uses','not an identifier')),undefined)
  assert.equal(pythonImportFailure(suggestion+'\nRuntimeError: unrelated'),undefined)
  const lock=n=>({path:'/private/lock',digest:String(n).repeat(64),wheels:[{name:'demo-'+n+'.0-py3-none-any.whl',sha256:'c'.repeat(64),file:'/private/wheel'}]})
  const locks=[1,2,3].map(lock),choices=locks.slice(1)
  const ctx={issue:{kind:'import-api',...failed},required:['demo','demo.api'],dependencies:[
    {scope:'direct',module:'demo',declaration:{file:'private_data.json',requirement:'demo>=1'}}],locks,previous:locks[0].digest,
    prior:[{issue:{kind:'missing-module',module:'demo'},to:locks[0].digest}]}
  const calls=[]
  const decision=await chooseEnvironment(ctx,choices,false,async prompt=>{
    calls.push(prompt)
    if(calls.length===1) return {choice:1,command:'forbidden'}
    if(calls.length===2) return {choice:0}
    return {choice:2}
  })
  assert.equal(calls.length,3)
  for (const p of calls) {
    assert.match(p,/demo==3.0/)
    assert.deepEqual(JSON.parse(p.split('\n')[1]).declared,['demo>=1'])
    assert.match(p,/import-api/)
    assert.match(p,/missing-module/)
    assert.doesNotMatch(p,/private|forbidden/)
  }
  assert.match(calls[1],/rejected/)
  assert.equal(decision.lock.digest,locks[2].digest)
  assert.equal(decision.decision.proposals,3)
  assert.equal(decision.decision.selectedChoice,2)
  assert.equal(decision.decision.choiceDigests[1],decision.lock.digest)
  assert.equal(decision.decision.rejections,2)
  const rejected=await chooseEnvironment(ctx,choices,false,async()=>({choice:'1'}))
  assert.equal(rejected.decision.by,'rejected')
  assert.equal(rejected.decision.rejections,6)
  assert.equal(rejected.lock,undefined)
  let invoked=0
  const unavailable=async()=>{invoked++;throw Error('do not disclose private_data')}
  const {environmentUnavailable}=await import('../commands/create/python-install-feedback.ts')
  const {DshTaskInterruption}=await import('../commands/create/paper2plugin/dsh-session.ts')
  for(const [kind,count,expected] of [['quota',0,/排队/],['timeout',1,/超时/],['rate-limit',6,/RATE_LIMIT/],['truncated',1,/截断/]]){
    const failed=await chooseEnvironment(ctx,choices.slice(0,1),false,async()=>{
      throw new DshTaskInterruption('do not disclose private_data',true,count,kind)
    })
    assert.equal(failed.lock,undefined)
    assert.equal(failed.decision.by,'unavailable')
    assert.deepEqual(failed.decision.interruption,{kind,attempts:count,retryable:true})
    assert.match(environmentUnavailable(failed.decision),expected)
    assert.doesNotMatch(JSON.stringify(failed)+environmentUnavailable(failed.decision),/private_data/)
  }
  const offline=await chooseEnvironment(ctx,choices,true,unavailable)
  assert.equal(offline.decision.by,'unavailable')
  assert.equal(offline.lock,undefined)
  const single=async p=>{
    const {choices}=JSON.parse(p.split('\n')[1])
    assert.equal(choices.length,1)
    assert.ok(!choices[0].verifiedForProject)
    return {choice:1}
  }
  assert.equal((await chooseEnvironment(ctx,choices.slice(0,1),false,single)).decision.by,'model')
  assert.equal((await chooseEnvironment(ctx,[],false,unavailable)).lock,undefined)
  assert.equal((await chooseEnvironment(ctx,locks.slice(0,2),false,single)).lock.digest,locks[1].digest)
  assert.equal((await chooseEnvironment(ctx,[locks[0]],false,unavailable)).lock,undefined)
  const sibling={...ctx,verified:locks[2].digest}
  const verified=await chooseEnvironment(sibling,locks,false,async p=>{
    const {choices}=JSON.parse(p.split('\n')[1])
    assert.equal(choices[0].verifiedForProject,true)
    assert.equal(choices[1].verifiedForProject,undefined)
    return {choice:1}
  })
  assert.equal(verified.decision.by,'model')
  assert.equal(verified.lock.digest,locks[2].digest)
  assert.deepEqual(verified.decision.choiceDigests,[locks[2].digest,locks[1].digest])
  for (const available of [choices.slice(0,1),choices.slice(1),choices]){
    assert.equal((await chooseEnvironment(sibling,available,true,unavailable)).lock,undefined)
    assert.equal((await chooseEnvironment(sibling,available,false,async()=>({choice:null}))).lock,undefined)
  }
  assert.equal((await chooseEnvironment({...ctx,verified:locks[0].digest},locks.slice(0,2),false,single)).lock.digest,locks[1].digest)
  assert.equal((await chooseEnvironment(sibling,[],false,unavailable)).lock,undefined)
  assert.equal(invoked,0)
  const fallback=await chooseEnvironment(ctx,choices,false,unavailable)
  assert.equal(invoked,1)
  assert.equal(fallback.decision.by,'unavailable')
  assert.equal(fallback.lock,undefined)
  assert.doesNotMatch(JSON.stringify(fallback.decision),/private_data/)
})

test('Python recovery explains import names using only matching reviewed wheel records',async t=>{
  const {recordedImportProviders}=await import('../commands/create/python-wheel-recovery.ts')
  const {pythonFeedback}=await import('../commands/create/python-install-feedback.ts')
  const root=mkdtempSync(join(tmpdir(),'paper-hints-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const registry=join(root,'wheel-sources.json')
  const record=(name,hash,imports)=>{
    const filename=name+'-1.0-py3-none-any.whl'
    return {filename,sha256:hash.repeat(64),imports,bytes:71,
      url:'https://files.pythonhosted.org/packages/ab/cd/'+'c'.repeat(60)+'/'+filename}
  }
  const a=record('alpha_dist','a',['alias','other'])
  const b=record('b_dist','b',['alias'])
  const c=record('not_locked','c',['missing'])
  const lock={path:join(root,'wheel-digests'),wheels:[b,a].map(w=>({name:w.filename,sha256:w.sha256}))}
  const hints=()=>recordedImportProviders([lock,lock],['alias.sub','missing','alias'])
  assert.deepEqual(await hints(),[])
  const save=wheels=>writeFileSync(registry,JSON.stringify({schemaVersion:1,wheels}))
  save([a,b,c])
  const providers=await hints()
  assert.deepEqual(providers,[{root:'alias',projects:['alpha-dist','b-dist']}])
  const feedback=pythonFeedback({locks:[],required:['alias.sub'],dependencies:[],
    issue:{kind:'missing-module',module:'alias.sub'},prior:[],recordedProviders:providers},[])
  assert.deepEqual(feedback.recordedTopLevelImports,providers)
  assert.deepEqual(feedback.observedImports,[{module:'alias.sub',requirement:undefined}])
  assert.deepEqual(feedback.choices,[])
  assert.doesNotMatch(JSON.stringify(feedback),/pythonhosted|wheel-digests|paper-hints-/)
  save([{...a,sha256:'d'.repeat(64)},c])
  assert.deepEqual(await hints(),[])
  save([a,a])
  await assert.rejects(hints(),/duplicate recorded wheel/)
})

test('an unresolved import across the search stays visible alongside a partial choice',async()=>{
  const {pythonFeedback,chooseEnvironment}=await import('../commands/create/python-install-feedback.ts')
  const lock={digest:'a'.repeat(64),wheels:[{name:'lib-1.0-py3-none-any.whl'}]}
  const ctx={issue:{kind:'missing-module',module:'lib'},dependencies:[],required:['lib'],observed:['lib','other'],
    prior:[],locks:[lock],importCoverage:{total:2,perChoice:1},uncoveredModules:['other'],
    unconfirmedImports:new Map([[lock.digest,['other']]])}
  const facts=pythonFeedback(ctx,[lock])
  assert.deepEqual(facts.uncoveredModules,['other'])
  assert.deepEqual(facts.choices[0].unconfirmedImports,['other'])
  const history=pythonFeedback({...ctx,prior:[{issue:{kind:'missing-module',module:'earlier'},
    by:'model',rejections:1,to:'b'.repeat(64)}]},[lock]).history
  assert.deepEqual(history[0].nextIssue,ctx.issue)
  assert.equal(history[0].attempted,'b'.repeat(12))
  assert.equal(history[0].rejectedProposals,1)
  let request
  const d=await chooseEnvironment(ctx,[lock],false,async prompt=>{request=prompt;return {choice:null}})
  assert.equal(d.decision.by,'declined')
  assert.deepEqual(d.decision.uncoveredModules,['other'])
  assert.match(request,/"uncoveredModules":\s*\[\s*"other"/)
  const local=await chooseEnvironment({...ctx,importCoverage:undefined},[],true)
  assert.equal(local.decision.by,'local')
  assert.deepEqual(local.decision.uncoveredModules,['other'])
  for (const patch of [{splitImports:true},{uncoveredModules:['unknown']},{uncoveredModules:['other','other']},
    {observed:['../file'],uncoveredModules:['../file']}])assert.throws(()=>pythonFeedback({...ctx,...patch},[]))
})

test('Python feedback links each observed import to its declared root and leaves unknown names unassigned',async()=>{
  const {pythonImportRequirements}=await import('../commands/create/paper2plugin/python-project.ts')
  const {pythonFeedback}=await import('../commands/create/python-install-feedback.ts')
  const requirement='Example-Lib==3.1.0+cpu'
  const dependencies=[{module:'example_lib',scope:'direct',declaration:{file:'private/requirements.txt',requirement}},
    {module:'local_module',scope:'conditional'}]
  const ctx={issue:{kind:'missing-module',module:'example_lib.tools'},required:['example_lib.tools'],
    observed:['local_module','example_lib.tools','OTHER_NAME'],prior:[],locks:[],dependencies}
  const v=pythonFeedback(ctx,[])
  assert.deepEqual(JSON.parse(JSON.stringify(v.observedImports)),[
    {module:'example_lib.tools',requirement},{module:'local_module'},{module:'OTHER_NAME'}])
  assert.doesNotMatch(JSON.stringify(v),/private|requirements\.txt/)
  assert.throws(()=>pythonImportRequirements([...dependencies,...dependencies],['local_module']),/duplicate/)
  assert.throws(()=>pythonImportRequirements(dependencies,['a..b']),/invalid Python import/)
  for(const spec of ['other-name==3','Example-Lib @ https://example.invalid','Example-Lib\n--extra-index-url x'])
    assert.throws(()=>pythonImportRequirements([{module:'example_lib',declaration:{requirement:spec}}],['example_lib']))
})

test('only one exact ABI suggests a local Python minor and only a tested exact source pin is eligible for API repair',async()=>{
  const {wheelMinor,failedSourcePin,pythonPinChanges}=await import('../commands/create/python-wheels.ts')
  const {pythonFeedback,chooseEnvironment}=await import('../commands/create/python-install-feedback.ts')
  const lock=(...tags)=>({digest:'b'.repeat(64),wheels:tags.map((tag,i)=>({name:(i?'helper':'some_lib')+'-1.0.0-'+tag+'.whl'}))})
  const py='py3-none-any',a='cp310-cp310-linux_x86_64',b='cp312-cp312-win_amd64'
  assert.equal(wheelMinor(lock(py,'cp37-abi3-manylinux_2_28_x86_64')),undefined)
  assert.equal(wheelMinor(lock(a,b)),undefined)
  assert.equal(wheelMinor(lock(py,a)), '3.10')
  assert.equal(wheelMinor(lock(b,py)), '3.12')
  const d=(requirement='some-lib==1.0',file='sub/requirements.txt',scope='direct')=>({module:'some_lib',scope,declaration:{requirement,file}})
  assert.equal(failedSourcePin([d()],'some_lib.api',lock(a)),'some_lib')
  assert.equal(failedSourcePin([d()],'other',lock(a)),undefined)
  for(const dep of [d('some-lib==1.0.*'),d('some-lib==1.0+cpu'),d('some-lib>=1'),d('some-lib!=1.1'),
    d('some-lib<2'),d('some-lib==2.0'),d(undefined,'pyproject.toml'),d(undefined,'setup.cfg'),d(undefined,undefined,'transitive')])
    assert.equal(failedSourcePin([dep],'some_lib',lock(a)),undefined)
  assert.deepEqual(pythonPinChanges([d()],['some_lib-1.0.0+cpu-'+a+'.whl']),[])
  const changed={digest:'c'.repeat(64),wheels:[{name:'some_lib-2.0-'+a+'.whl'}]}
  const context={issue:{kind:'import-api',module:'some_lib',symbol:'new_symbol'},required:['some_lib'],
    locks:[lock(a),changed],prior:[],dependencies:[d()],previous:lock(a).digest}
  const message=pythonFeedback(context,[changed])
  assert.equal(message.choices[0].python,'3.10')
  assert.deepEqual(message.choices[0].pinChanges,[{declared:'some-lib==1.0',installed:'2.0'}])
  assert.ok(!JSON.stringify(message).includes('requirements.txt'))
  const offline=await chooseEnvironment(context,[changed],true)
  assert.equal(offline.decision.by,'unavailable')
  assert.equal(offline.lock,undefined)
  const declined=await chooseEnvironment(context,[changed],false,async()=>({choice:null}))
  assert.equal(declined.decision.by,'declined')
  assert.equal(declined.decision.proposals,1)
  assert.equal(declined.lock,undefined)
  const selected=await chooseEnvironment(context,[changed],false,async prompt=>{
    assert.match(prompt,/some-lib==1\.0/)
    return {choice:1}
  })
  assert.equal(selected.decision.by,'model')
  assert.equal(selected.lock.digest,changed.digest)
  assert.equal((await chooseEnvironment({...context,verified:changed.digest},[changed],true)).decision.by,'unavailable')
})

test('a changed import API is repaired in a new reviewed environment within the same recheck budget',
  {skip:process.env.DSH_MED_TEST_PAPER_WHEELS!=='1'},async t=>{
  const {store,bundle}=await reviewedStore(t,true)
  const a=bundle('minimal',[['paper_api','1.0.0','old=2\n']])
  bundle('same-api',[['paper_api','1.0.0','old=2\n'],['paper_helper','1.0.0','']])
  const b=bundle('compatible',[['paper_api','2.0.0','expected=2\n'],['paper_helper','1.0.0',''],['another_helper','1.0.0','']])
  const source=await project({...modules,[entry]:'from paper_api import expected\n'+modules[entry],
    'requirements.txt':'paper-api>=1.0.0\n'})
  const first=await build(source,2)
  process.env.DSH_MED_PYTHON_WHEEL_STORE=store
  const draft=first.graph.draftId
  const id=first.graph.nodes[0].entryId
  const result=cli(['install','repair','run',id,'--max-rounds','2','--json']).checks[0]
  assert.equal(result.actualRechecks,2)
  assert.equal(result.attempts.length,3)
  assert.deepEqual(result.repairHistory.map(h=>h.to),[a,b])
  assert.deepEqual(result.repairHistory[1].issue,{kind:'import-api',module:'paper_api',symbol:'expected'})
  assert.equal(result.trust,'formal')
  delete process.env.DSH_MED_PYTHON_WHEEL_STORE
  const resumed=cli(['create','build','--draft',draft,'--resume','--json'])
  const config=read(resumed.installation.file).entries[0].config
  assert.equal(config.wheelLockSha256,b)
  assert.equal(resumed.graph.nodes[0].entryId,id)
  assert.equal(resumed.graph.nodes[0].version,first.graph.nodes[0].version)
})

test('a missing submodule from a recorded wheel prefers an untried allowed release within the budget',
  {skip:process.env.DSH_MED_TEST_PAPER_WHEELS!=='1'},async t=>{
  const {dir,store,bundle}=await reviewedStore(t,true)
  const {pathToFileURL}=await import('node:url')
  const {wheelLock}=await import('../commands/create/python-wheels.ts')
  const old=['paper_api','1.0.0',{'__init__.py':'old=1\n'}]
  const helper=['paper_helper','1.0.0','']
  const first=bundle('first',[old])
  bundle('same-version',[old,helper])
  const updated=bundle('updated',[
    ['paper_api','2.0.0',{'__init__.py':'','nested.py':'value=1\n'}],helper,['another_helper','1.0.0','']])
  const source=await project({...modules,[entry]:'import paper_api.nested\n'+modules[entry],
    'requirements.txt':'paper-api>=1.0.0\n'})
  const id=(await build(source,2)).graph.nodes[0].entryId
  const payloads={}
  for (const group of ['first','same-version','updated']) {
    const folder=join(store,group)
    const lock=await wheelLock(join(folder,'wheel-digests'))
    const wheels=lock.wheels.map(({name:filename,sha256,file})=>{
      const url='https://files.pythonhosted.org/packages/ab/cd/'+sha256.slice(0,60)+'/'+filename
      const bytes=readFileSync(file)
      payloads[url]=bytes.toString('base64')
      rmSync(file)
      return {filename,url,sha256,bytes:bytes.length,imports:[filename.split('-')[0]]}
    })
    writeFileSync(join(folder,'wheel-sources.json'),JSON.stringify({schemaVersion:1,wheels}))
  }
  const stub=join(dir,'wheels.mjs')
  writeFileSync(stub,'const bodies='+JSON.stringify(payloads)+'\n'+
    'const model=globalThis.fetch\n'+
    'globalThis.fetch=async (u,opts)=>Object.hasOwn(bodies,u)?new Response(Buffer.from(bodies[u],"base64")):model(u,opts)\n')
  process.env.NODE_OPTIONS+=' --import='+pathToFileURL(stub).href
  process.env.DSH_MED_PYTHON_WHEEL_STORE=store
  process.env.DSH_MED_PYTHON_WHEEL_FETCH='recorded'
  const result=cli(['install','repair','run',id,'--max-rounds','2','--json']).checks[0]
  assert.equal(result.trust,'formal')
  assert.deepEqual(result.repairHistory.map(h=>h.to),[first,updated])
  assert.deepEqual(result.repairHistory[1].issue,{kind:'missing-module',module:'paper_api.nested'})
  assert.equal(result.repairHistory[1].pinChanges,undefined)
})

test('a reviewed alternate pin requires an actual failed pinned import and survives verify and resume',
  {skip:process.env.DSH_MED_TEST_PAPER_WHEELS!=='1'},async t=>{
  const {store,bundle}=await reviewedStore(t,true)
  const changed=bundle('compatible',[['paper_api','2.0.0','expected=2\n']])
  const source=await project({...modules,[entry]:'from paper_api import expected\n'+modules[entry],
    'requirements.txt':'paper-api==1.0.0\n'})
  const first=await build(source,2)
  process.env.DSH_MED_PYTHON_WHEEL_STORE=store
  const draft=first.graph.draftId,id=first.graph.nodes[0].entryId
  const run=exit=>cli(['install','repair','run',id,'--max-rounds','2','--json'],exit).checks[0]
  const missing=run(2)
  assert.equal(missing.actualRechecks,0)
  assert.equal(missing.repairHistory[0].excluded.versions,1)
  assert.deepEqual(missing.repairHistory[0].versionConflicts,[{declared:'paper-api==1.0.0',available:['2.0.0']}])
  assert.match(missing.guidance,/paper-api==1\.0\.0.*2\.0\.0/)
  const pinned=bundle('declared',[['paper_api','1.0.0','old=3\n']])
  bundle('same-api',[['paper_api','1.0.0','old=3\n'],['paper_helper','1.0.0','']])
  const recovered=run(0)
  const changes=[{declared:'paper-api==1.0.0',installed:'2.0.0'}]
  assert.equal(recovered.trust,'formal')
  assert.deepEqual(recovered.repairHistory.map(h=>h.to),[pinned,changed])
  assert.equal(recovered.repairHistory[1].issue.kind,'import-api')
  assert.deepEqual(recovered.repairHistory[1].pinChanges,changes)
  assert.equal(recovered.repairHistory[1].choices,1)
  assert.equal(recovered.repairHistory[1].by,'model')
  assert.equal(recovered.repairHistory[1].sessions.length,1)
  delete process.env.DSH_MED_PYTHON_WHEEL_STORE
  rmSync(store,{recursive:true})
  assert.equal(cli(['install','verify',id,'--json']).checks[0].check.status,'passed')
  const resumed=cli(['create','build','--draft',draft,'--resume','--json'])
  assert.equal(resumed.review.digest,first.review.digest)
  const evidence=read(resumed.installation.file)
  assertPaperInstall(evidence)
  assert.equal(evidence.entries[0].config.wheelLockSha256,changed)
  assert.deepEqual(evidence.entries[0].config.pythonPinChanges,changes)
  const {digest:ignored,...tampered}=structuredClone(evidence)
  tampered.entries[0].config.pythonPinChanges[0].installed='4.0.0'
  assert.throws(()=>assertPaperInstall({...tampered,digest:snapshotDigest(tampered)}),/pin differs from wheel lock/)
  assert.equal(resumed.graph.nodes[0].pythonProject.dependencies.find(d=>d.module==='paper_api').declaration.requirement,'paper-api==1.0.0')
})

test('reviewed lock scoring distinguishes interpreter modules from wheel contents',async t=>{
  const {reviewedLocks,matchingLocks}=await import('../commands/create/python-wheel-recovery.ts')
  const {MissingPythonModules}=await import('../commands/create/generated-python-install.ts')
  const {store,bundle}=await reviewedStore(t)
  const omitted=process.platform==='win32'?'posix':'winsound'
  bundle('runtime',[['paper_support','1.0.0','raise RuntimeError()\n'],[omitted,'1.0.0','raise RuntimeError()\n']])
  const locks=await reviewedLocks(store)
  const withPackage=(m,dependencies=[])=>matchingLocks(locks,dependencies,[m],[],false,[m,'paper_support'])
  const combined=await withPackage('email')
  assert.deepEqual(combined.matches,locks)
  assert.deepEqual(combined.importCoverage,{total:2,perChoice:2})
  assert.deepEqual((await withPackage('sys')).matches,locks)
  assert.deepEqual((await withPackage('email.unknown')).matches,[])
  assert.deepEqual((await withPackage(omitted)).matches,[])
  assert.deepEqual((await matchingLocks(locks,[],['email'],[],false)).matches,[])
  assert.deepEqual((await withPackage('email',[{module:'email',scope:'direct',declaration:{requirement:'email==2'}}])).matches,[])
  const missing=new MissingPythonModules([omitted],undefined,[omitted])
  assert.match(missing.message,/标准库模块.*DSH_MED_PYTHON /)
  assert.doesNotMatch(missing.message,/WHEEL_STORE/)
  const multiple=new MissingPythonModules([omitted,'paper_support'],undefined,[omitted])
  assert.match(multiple.message,/标准库模块.*WHEEL_STORE/)
})

test('a venv bootstrap failure excludes that Python minor even for pure wheels and hides paths',async t=>{
  const {reviewedLocks,matchingLocks}=await import('../commands/create/python-wheel-recovery.ts')
  const {preparePythonWheels,wheelInterpreter,WheelBootstrapFailure}=await import('../commands/create/python-wheels.ts')
  const {pythonIssue}=await import('../commands/create/python-install-feedback.ts')
  const {dir,store,bundle}=await reviewedStore(t)
  bundle('minimal',[['paper_bootstrap','1.0.0','ok=True\n']])
  bundle('other',[['paper_bootstrap','2.0.0','ok=True\n']])
  const locks=await reviewedLocks(store)
  const [bin,...args]=await wheelInterpreter()
  const minor=spawnSync(bin,[...args,'-I','-c','import sys; print("%d.%d"%sys.version_info[:2])'],{encoding:'utf8'}).stdout.trim()
  assert.match(minor,/^3\.\d+$/)
  assert.deepEqual(pythonIssue({unavailableVenv:minor}),{kind:'venv-setup',python:minor})
  const same=await matchingLocks(locks,[],['paper_bootstrap'],[],false,[],new Set([minor]))
  assert.equal(same.excluded.platform,2)
  assert.deepEqual(same.matches,[])
  assert.equal((await matchingLocks(locks,[],['paper_bootstrap'],[],false,[],new Set(['3.999']))).matches.length,2)
  if (process.platform==='win32') return
  const path=join(dir,'stub-python')
  const host={path,runtime:minor+'.0-linux-x86_64'}
  writeFileSync(path,'#!/bin/sh\necho "ensurepip failed in /tmp/private_path" >&2\nexit 1\n',{mode:0o700})
  await assert.rejects(preparePythonWheels(dir,host,locks[0]),e=>
    e instanceof WheelBootstrapFailure && e.python===minor && !String(e).includes('private_path'))
  assert.equal(existsSync(join(dir,'venv')),false)
  writeFileSync(path,'#!/bin/sh\necho "No space left on device" >&2\nexit 1\n')
  await assert.rejects(preparePythonWheels(dir,host,locks[0]),e=>
    !(e instanceof WheelBootstrapFailure) && /unable to create isolated/.test(e.message))
})

test('an explicit handoff lock can supply missing wheels only from the identical reviewed store lock',
  {skip:process.env.DSH_MED_TEST_PAPER_WHEELS!=='1'},async t=>{
  const {dir,store,bundle}=await reviewedStore(t)
  const {preparePythonWheels,wheelLock}=await import('../commands/create/python-wheels.ts')
  const {pythonHost}=await import('../commands/create/python-check-base.ts')
  const host=await pythonHost([pythonExecutable()],dir)
  const digest=bundle('reviewed',[['paper_one','1.0.0','a=1\n'],['paper_two','2.0.0','b=2\n']])
  const reviewed=join(store,'reviewed'),file=join(reviewed,'wheel-digests')
  const bytes=readFileSync(file), handoff=join(dir,'handoff')
  mkdirSync(handoff)
  const selected=join(handoff,digest+'.txt'), shared=join(reviewed,digest+'.txt')
  writeFileSync(selected,bytes)
  process.env.DSH_MED_PYTHON_WHEEL_STORE=reviewed
  const lock=await wheelLock(selected)
  const check=async name=>{
    const root=join(dir,name)
    mkdirSync(root)
    return preparePythonWheels(root,host,lock)
  }
  await assert.rejects(check('unapproved'),/missing reviewed wheel file/)
  writeFileSync(shared,bytes.toString().split('\n').slice(0,1).join('\n')+'\n')
  await assert.rejects(check('changed'),/exported Python wheel lock changed/)
  writeFileSync(shared,bytes)
  assert.ok(existsSync(await check('offline')))
  assert.equal(readFileSync(join(dir,'offline','venv','.reviewed-wheels'),'utf8'),digest)
  assert.ok(!existsSync(lock.wheels[0].file))
  // A missing first wheel must not hide changed bytes of a later local one.
  writeFileSync(lock.wheels[1].file,'tampered')
  await assert.rejects(check('bad-local'),/size or SHA-256 mismatch/)
  rmSync(lock.wheels[1].file)
  writeFileSync(join(reviewed,lock.wheels[0].name),'tampered')
  await assert.rejects(check('bad-cache'),/size or SHA-256 mismatch/)
})

test('recorded recovery uses a complete local cache and never falls back to a registry without a manifest',
  {skip:process.env.DSH_MED_TEST_PAPER_WHEELS!=='1'},async t=>{
  const {dir,store,bundle}=await reviewedStore(t)
  const {preparePythonWheels,wheelLock}=await import('../commands/create/python-wheels.ts')
  const {pythonHost}=await import('../commands/create/python-check-base.ts')
  const digest=bundle('working',[['paper_cached','1.0.0','n=1\n']])
  const wd=join(store,'working')
  const lock=await wheelLock(join(wd,'wheel-digests'))
  const host=await pythonHost([pythonExecutable()],dir)
  process.env.DSH_MED_PYTHON_WHEEL_FETCH='recorded'
  let calls=0
  const original=globalThis.fetch
  globalThis.fetch=async()=>{calls++;throw Error('unexpected registry request')}
  t.after(()=>{globalThis.fetch=original})
  const check=async name=>{
    const root=join(dir,name)
    mkdirSync(root)
    return preparePythonWheels(root,host,lock,undefined,true)
  }
  assert.ok(existsSync(await check('ready')))
  assert.equal(readFileSync(join(dir,'ready','venv','.reviewed-wheels'),'utf8'),digest)
  const {name:filename,sha256,file}=lock.wheels[0]
  const url='https://files.pythonhosted.org/packages/ab/cd/'+'c'.repeat(60)+'/'+filename
  const sources=join(wd,'wheel-sources.json')
  writeFileSync(sources,JSON.stringify({schemaVersion:1,wheels:[{filename,sha256,url,bytes:1}]}))
  await assert.rejects(check('wrong-size'),/size or SHA-256 mismatch/)
  rmSync(sources)
  rmSync(file)
  await assert.rejects(check('missing'),/missing wheel-sources\.json/)
  assert.equal(calls,0)
})

test('offline repair ranks only pinned matching check bases and still verifies the mounted environment',
  {skip:process.platform!=='linux'},async t=>{
  const {matchingLocks,reviewedLocks}=await import('../commands/create/python-wheel-recovery.ts')
  const {pythonHost,pythonCheckBases,checkedPythonBase}=await import('../commands/create/python-check-base.ts')
  const {intakeHash}=await import('../core/shared/fs-lock.ts')
  const dir=workspace(t),store=join(dir,'store'),index=join(dir,'index.json')
  mkdirSync(store)
  const host=await pythonHost([pythonExecutable()],dir)
  const filename='checked_lib-1.2.3-py3-none-any.whl'
  const sha256='1'.repeat(64)
  const contents=sha256+'  wheels/'+filename+'\n'
  const digest=intakeHash(Buffer.from(contents))
  writeFileSync(join(store,digest+'.txt'),contents)
  const locks=await reviewedLocks(store)
  const base={lockSha256:digest,runtime:host.runtime,sha256:'2'.repeat(64)}
  for (const k of ['DSH_MED_PYTHON_CHECK_BASES','DSH_MED_PYTHON_CHECK_BASES_SHA256','DSH_MED_PYTHON_WHEEL_FETCH']) {
    const prior=process.env[k]
    delete process.env[k]
    t.after(()=>{if (prior===undefined) delete process.env[k];else process.env[k]=prior})
  }
  const setIndex=bases=>{
    const bytes=Buffer.from(JSON.stringify({schemaVersion:1,bases}))
    writeFileSync(index,bytes)
    process.env.DSH_MED_PYTHON_CHECK_BASES=index
    process.env.DSH_MED_PYTHON_CHECK_BASES_SHA256=intakeHash(bytes)
  }
  const find=()=>matchingLocks(locks,[],['checked_alias'],[],false)
  assert.equal(await pythonCheckBases(),undefined)
  setIndex([])
  await assert.rejects(find(),/invalid Python check base manifest/)
  setIndex([base,base])
  await assert.rejects(find(),/duplicate Python check base/)
  setIndex([base])
  writeFileSync(index,'{}')
  await assert.rejects(find(),/manifest changed/)
  setIndex([base])
  assert.equal((await find()).excluded.files,1)
  const url='https://files.pythonhosted.org/packages/ab/cd/'+'c'.repeat(60)+'/'+filename
  const record={filename,sha256,url,bytes:100,imports:['checked_alias']}
  const sources=row=>writeFileSync(join(store,'wheel-sources.json'),JSON.stringify({schemaVersion:1,wheels:[row]}))
  sources({...record,sha256:'0'.repeat(64)})
  await assert.rejects(find(),/changed wheel source/)
  sources(record)
  setIndex([{...base,lockSha256:'0'.repeat(64)}])
  assert.equal((await find()).excluded.files,1)
  setIndex([{...base,runtime:'3.999.0-linux-x86_64'}])
  assert.equal((await find()).excluded.platform,1)
  setIndex([base])
  assert.deepEqual((await find()).matches,locks)
  // A source hint is never authority to run the interpreter. Reject a false
  // marker and a writable tree even with a valid index and matching lock.
  const venv=join(dir,digest,'venv')
  mkdirSync(join(venv,'bin'),{recursive:true})
  writeFileSync(join(venv,'bin','python'),'')
  writeFileSync(join(venv,'.reviewed-wheels'),'0'.repeat(64))
  await assert.rejects(checkedPythonBase(host,locks[0]),/Python check base changed/)
  writeFileSync(join(venv,'.reviewed-wheels'),digest)
  await assert.rejects(checkedPythonBase(host,locks[0]),/writable Python check base/)
})

test('wheel exclusions name only missing interpreter versions, keeping platform and import failures distinct',async()=>{
  const {exclusionSummary}=await import('../commands/create/python-wheel-recovery.ts')
  const platform={metadata:0,files:0,platform:3,versions:0,modules:0}
  assert.equal(exclusionSummary(platform,[]),'平台或 Python 环境不符 3 组')
  const summary=exclusionSummary(platform,['3.12','3.11','3.11'])
  assert.match(summary,/Python 3\.11、3\.12。请用 DSH_MED_PYTHON/)
  assert.doesNotMatch(summary,/缺少所需模块/)
  assert.throws(()=>exclusionSummary(platform,['/home/test/python3.11']),/invalid Python interpreter gap/)
  assert.throws(()=>exclusionSummary({...platform,platform:0},['3.11']),/invalid Python interpreter gap/)
})

test('explicitly selected paper install locks can be reused without copying or renaming them',async t=>{
  const {reviewedLocks,matchingLocks}=await import('../commands/create/python-wheel-recovery.ts')
  const {symlinkSync}=await import('node:fs')
  const {hash}=await import('../../docs/examples/metaharness/paper-batch-io.mjs')
  const root=mkdtempSync(join(tmpdir(),'paper-pinned-deps-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const contents='b'.repeat(64)+'  wheels/checked_lib-1.2.3-py3-none-any.whl\n'
  const digest=hash(contents), path=join(root,digest+'.txt')
  writeFileSync(path,contents)
  writeFileSync(join(root,'unreviewed.txt'),contents)
  const locks=await reviewedLocks(root)
  assert.deepEqual(locks.map(l=>[l.digest,l.path]),[[digest,path]])
  const deps=[{module:'checked_lib',scope:'direct',declaration:{requirement:'checked-lib==1.2.3'}}]
  const absent=await matchingLocks(locks,deps,['checked_lib'],[],false)
  assert.deepEqual(absent.matches,[])
  assert.equal(absent.excluded.files,1)
  assert.deepEqual(absent.missingInterpreters,[])
  assert.deepEqual(absent.uncoveredModules,[])
  assert.deepEqual((await matchingLocks(locks,deps,['checked_lib'],[],true)).matches,locks)
  const incomplete=await matchingLocks(locks,deps,['unrelated'],[],true,['checked_lib','unrelated'])
  assert.equal(incomplete.excluded.modules,1)
  assert.deepEqual(incomplete.uncoveredModules,['unrelated'])
  assert.equal(incomplete.splitImports,undefined)
  const extra={...locks[0],digest:'d'.repeat(64),wheels:[{...locks[0].wheels[0],name:'other_lib-2.0-py3-none-any.whl',sha256:'d'.repeat(64)}]}
  const direct=[...deps,{module:'other_lib',scope:'direct',declaration:{requirement:'other-lib==2.0'}}]
  const imports=direct.map(d=>d.module)
  const split=await matchingLocks([...locks,extra],direct,imports,[],true,imports)
  assert.equal(split.splitImports,true)
  assert.deepEqual(split.uncoveredModules,[])
  assert.deepEqual(split.matches,[])
  const partial=await matchingLocks([...locks,extra],direct,['checked_lib'],[],true,imports)
  assert.deepEqual(partial.matches,locks)
  assert.equal(partial.splitImports,true)
  assert.deepEqual(partial.importCoverage,{total:2,perChoice:1})
  const together={...extra,digest:'e'.repeat(64),wheels:[...extra.wheels,...locks[0].wheels]}
  const both=await matchingLocks([...locks,extra,together],direct,['checked_lib'],[],true,imports)
  assert.deepEqual(both.matches,[together])
  assert.equal(both.splitImports,undefined)
  assert.deepEqual(both.importCoverage,{total:2,perChoice:2})
  const {pythonFeedback}=await import('../commands/create/python-install-feedback.ts')
  const note=pythonFeedback({required:['checked_lib'],issue:{kind:'missing-module',module:'checked_lib'},
    dependencies:direct,prior:[],locks,splitImports:partial.splitImports,importCoverage:partial.importCoverage,
    unconfirmedImports:partial.unconfirmedImports},partial.matches)
  assert.deepEqual(note.importCoverage,partial.importCoverage)
  assert.equal(note.splitImports,true)
  assert.deepEqual(note.choices[0].unconfirmedImports,['other_lib'])
  // Equal coverage can refer to different modules. DSH may see the
  // verified sibling's choice first, independently of the score order.
  const tied=await matchingLocks([...locks,extra],direct,[],[],true,imports)
  assert.equal(tied.matches.length,2)
  const feedback=pythonFeedback({required:[],issue:{kind:'missing-module',module:'checked_lib'},
    dependencies:direct,prior:[],locks,unconfirmedImports:tied.unconfirmedImports},[extra,locks[0]])
  assert.deepEqual(feedback.choices.map(c=>c.unconfirmedImports),[['checked_lib'],['other_lib']])
  assert.equal(both.unconfirmedImports.has(together.digest),false)
  const long=await matchingLocks(locks,direct,['checked_lib'],[],true,
    ['checked_lib',...Array.from({length:20},(_,i)=>'lib_'+i)])
  assert.deepEqual(long.unconfirmedImports.get(locks[0].digest),Array.from({length:16},(_,i)=>'lib_'+i))
  const changed=[{...deps[0],declaration:{requirement:'checked-lib==1.2.4'}}]
  const conflict=await matchingLocks(locks,changed,['checked_lib'],[],true)
  assert.equal(conflict.excluded.versions,1)
  assert.deepEqual(conflict.versionConflicts,[{declared:'checked-lib==1.2.4',available:['1.2.3']}])
  const twoPins=[...changed,{...direct[1],declaration:{requirement:'other-lib==3.0'}}]
  const multiple=await matchingLocks([together],twoPins,imports,[],true,imports)
  assert.equal(multiple.excluded.versions,1)
  assert.deepEqual(multiple.matches,[])
  assert.deepEqual(multiple.versionConflicts,[
    {declared:'checked-lib==1.2.4',available:['1.2.3']},
    {declared:'other-lib==3.0',available:['2.0']},
  ])
  const bounded=Array.from({length:10},(_,i)=>({module:'lib_'+i,scope:'direct',declaration:{requirement:'lib-'+i+'==2'}}))
  const incompatible={...together,wheels:bounded.map(dep=>({...locks[0].wheels[0],name:dep.module+'-1-py3-none-any.whl'}))}
  const limited=await matchingLocks([incompatible],bounded,['lib_0'],[],true)
  assert.equal(limited.excluded.versions,1)
  assert.equal(limited.versionConflicts.length,8)
  assert.deepEqual(limited.matches,[])
  const alternate={...incompatible,digest:'9'.repeat(64),wheels:incompatible.wheels.map((w,i)=>
    i<9 ? {...w,name:w.name.replace('-1-', '-2-')} : w)}
  const fair=await matchingLocks([incompatible,alternate],bounded,['lib_0'],[],true)
  assert.equal(fair.excluded.versions,2)
  assert.deepEqual(fair.versionConflicts.map(c=>c.declared),
    [0,9,1,2,3,4,5,6].map(i=>'lib-'+i+'==2'))
  assert.deepEqual(fair.matches,[])
  const renamed=name=>[{...locks[0],wheels:[{...locks[0].wheels[0],name}]}]
  const specific=[{...deps[0],declaration:{requirement:'checked-lib==1.2.3+gpu'}}]
  const cpu=renamed('checked_lib-1.2.3+cpu-py3-none-any.whl')
  const unavailable=await matchingLocks(cpu,specific,['checked_lib'],[],true)
  assert.deepEqual(unavailable.matches,[])
  assert.deepEqual(unavailable.versionConflicts,[{declared:'checked-lib==1.2.3+gpu',available:['1.2.3+cpu']}])
  assert.deepEqual(unavailable.uncoveredModules,[])
  const platform=await matchingLocks(renamed('checked_lib-1.2.3-cp25-cp25-win32.whl'),specific,['checked_lib'],[],true)
  assert.equal(platform.excluded.platform,1)
  assert.deepEqual(platform.missingInterpreters,[])
  assert.deepEqual(platform.versionConflicts,[])
  assert.deepEqual(platform.uncoveredModules,[])
  assert.equal((await matchingLocks(renamed('invalid.whl'),deps,['checked_lib'],[],true)).excluded.metadata,1)
  writeFileSync(path,contents.replace('1.2.3','1.2.4'))
  await assert.rejects(reviewedLocks(root),/exported Python wheel lock changed/)
  if (process.platform!=='win32') {
    rmSync(path)
    symlinkSync('unreviewed.txt',path)
    await assert.rejects(reviewedLocks(root),/invalid wheel/)
  }
})

test('a script in an empty package freezes its absolute sibling imports and keeps ambiguous layouts unchanged', async t=>{
  const dir=workspace(t)
  const name='score.py', entry='src/commands/'+name
  const files={
    'src/commands/__init__.py':'',
    [entry]:'from local_score import combine\n'+py.replace('return x+y','return combine(x,y)'),
    'src/commands/local_score.py':'from local_value import offset\ndef combine(x,y): return x+y+offset\n',
    'src/commands/local_value.py':'offset=4\n',
  }
  const data=await project(files,{entry})
  const snap=data.repoProbe.pythonProjects.projects[name]
  assert.equal(snap.root,'src/commands')
  assert.deepEqual(snap.files.map(f=>f.path),Object.keys(files).sort())
  assert.deepEqual(snap.missing,[])
  assert.equal(snap.dependencies,undefined)
  const result=await build(data)
  assert.equal(result.graph.nodes[0].runStatus,'formal')
  if (process.platform!=='win32') {
    const row=read(join(dir,'inventory/index.json')).entries[0]
    const details=read(join(dir,'inventory',row.installationCheck.report)).outcome.plan.details
    const probe=spawnSync(details.shimPath,['--json','{"x":3}'],{encoding:'utf8',timeout:15000})
    assert.equal(probe.status,0,probe.stderr)
    assert.deepEqual(JSON.parse(probe.stdout),{result:9})
  }
  for (const extra of [
    {'src/commands/__init__.py':'registered=True\n'},
    {'src/local_score.py':'def combine(x,y): return x-y\n'},
    {[entry]:'from . import local_value\n'+files[entry]},
    {'src/commands/local_score/__init__.py':''},
    {'requirements.txt':'local-score==1.0.0\n'},
    {[entry]:'import json\n'+files[entry],'src/commands/json.py':'unrelated=True\n'},
  ]) {
    const other=await project({...files,...extra},{entry})
    assert.equal(other.repoProbe.pythonProjects.projects[name].root,'src',Object.keys(extra).join(', '))
  }
})

test('a loose single-file entry loads from its own folder even under a regular library namespace',async t=>{
  const dir=workspace(t)
  const name='compute_offset.py',entry='email/'+name
  const source='try:\n    import optional_missing_runtime_example\nexcept ImportError:\n    pass\n'+py
  const data=await project({[entry]:source},{entry})
  const frozen=data.repoProbe.pythonProjects.projects[name]
  assert.equal(frozen.root,'email')
  assert.deepEqual(frozen.files.map(f=>f.path),[entry])
  const result=await build(data)
  assert.equal(result.graph.nodes[0].runStatus,'formal')
  const row=read(join(dir,'inventory/index.json')).entries[0]
  const details=read(join(dir,'inventory',row.installationCheck.report)).outcome.plan.details
  if (process.platform!=='win32') {
    const probe=spawnSync(details.shimPath,['--json','{"x":3}'],{encoding:'utf8',timeout:15000})
    assert.equal(probe.status,0,probe.stderr)
    assert.deepEqual(JSON.parse(probe.stdout),{result:5})
  }
  const packaged=await project({[entry]:source,'email/__init__.py':'# package\n'},{entry})
  assert.equal(packaged.repoProbe.pythonProjects.projects[name].root,'')
  const relative=await project({[entry]:'from . import missing_support\n'+py},{entry})
  assert.equal(relative.repoProbe.pythonProjects.projects[name].root,'')
})

test('a loose command that shadows its own parent namespace runs the verified script',async t=>{
  const dir=workspace(t)
  const path='reports/reports.py'
  const code=[
    'import argparse',
    'from offsets import increment',
    'if __name__=="__main__":',
    '    parser=argparse.ArgumentParser()',
    '    parser.add_argument("--value",type=int,required=True)',
    '    print(increment(parser.parse_args().value))',
  ].join('\n')
  const data=await project({[path]:code,'reports/offsets.py':'def increment(x): return x+1\n'},{entry:path})
  const result=await build(data)
  assert.equal(result.graph.nodes[0].runStatus,'formal')
  const row=read(join(dir,'inventory/index.json')).entries[0]
  const details=read(join(dir,'inventory',row.installationCheck.report)).outcome.plan.details
  if (process.platform==='win32')return
  const probe=spawnSync(details.shimPath,['--value','7'],{encoding:'utf8',timeout:15000})
  assert.equal(probe.status,0,probe.stderr)
  assert.equal(probe.stdout.trim(),'8')
})

test('Python distribution metadata failures use the package identity and reject unrelated errors',async()=>{
  const {missingPythonDistribution}=await import('../commands/create/generated-python-install.ts')
  const {pythonIssue}=await import('../commands/create/python-install-feedback.ts')
  const error='importlib.metadata.PackageNotFoundError: No package metadata was found for demo-utils'
  const distribution=missingPythonDistribution('traceback\n'+error+'\n')
  assert.equal(distribution,'demo-utils')
  assert.deepEqual(pythonIssue({missingPythonDistribution:distribution}),{kind:'missing-distribution',distribution})
  for (const unsafe of [error+'\nValueError: ignored',error+' --index-url=somewhere',error.replace('demo-utils','sk-example'),
    error.replace('demo-utils','../fixture'),error.replace('importlib.metadata','unknown')])assert.equal(missingPythonDistribution(unsafe),undefined)
})

test('metadata lookup reruns only with a complete matching distribution and keeps the fixed entry',
  {skip:process.env.DSH_MED_TEST_PAPER_WHEELS!=='1'},async t=>{
  const {store,bundle}=await reviewedStore(t,true)
  const dependency=['wheel_caller','1.0.0','from importlib.metadata import version\nvalue=version("hidden-dist")\n']
  const missing=bundle('first',[dependency])
  const installed=bundle('second',[dependency,['hidden_dist','1.2.0','value=3\n']])
  bundle('decoy',[dependency,['irrelevant','1.0.0','value=2\n']])
  const source=await project({...modules,[entry]:'import wheel_caller\n'+modules[entry]})
  const first=await build(source,2)
  process.env.DSH_MED_PYTHON_WHEEL_STORE=store
  const result=cli(['create','build','--draft',first.graph.draftId,'--resume','--repair','--json'])
  const check=result.draft.localInventory.installationChecks[0]
  assert.equal(check.trust,'formal')
  assert.deepEqual(check.attempts.slice(1).map(h=>h.lockSha256),[missing,installed])
  assert.deepEqual(check.repairHistory.at(-1).issue,{kind:'missing-distribution',distribution:'hidden-dist'})
  assert.equal(check.actualRechecks,2)
  assert.equal(result.graph.reviewDigest,first.graph.reviewDigest)
  assert.equal(read(result.installation.file).entries[0].config.wheelLockSha256,installed)
})

test('a release tag may cover local wheel builds while the exact variant remains pinned',async t=>{
  const {readWheelSources}=await import('../commands/create/python-wheel-sources.ts')
  const registry=join(workspace(t),'wheel-sources.json')
  const valid=new Ajv2020({strictSchema:false}).compile(JSON.parse(readFileSync('docs/schemas/paper-wheel-sources.schema.json')))
  const read=async(tag,version,patch={})=>{
    const filename='test_pkg-'+version+'-cp39-abi3-manylinux_2_28_x86_64.whl'
    const url='https://github.com/example/tool/releases/download/'+tag+'/'+encodeURIComponent(filename)
    const item={filename,url,sha256:'b'.repeat(64),bytes:123,version,releaseCommit:'c'.repeat(40),
      assetPath:'/github-production-release-asset/101/7bbe3fb9-615d-4f7a-9417-9eedfd0849fe',...patch}
    writeFileSync(registry,JSON.stringify({schemaVersion:1,wheels:[item]}))
    const record=(await readWheelSources(registry)).get(filename.toLowerCase())
    assert(valid({schemaVersion:1,wheels:[record]}))
    return record
  }
  const local=await read('v2.1.0','2.1.0+cpu')
  assert.equal(local.version,'2.1.0+cpu')
  assert.match(local.url,/2\.1\.0%2Bcpu-/)
  await read('test_pkg-2.1rc1','2.1rc1+build.1')
  await read('2.1.post1','2.1.post1+variant')
  for(const tag of ['v2.1','v2.1.1','v2.1.0+gpu','latest','other-2.1.0'])
    await assert.rejects(read(tag,'2.1.0+cpu'),/pinned versioned/)
  for(const suffix of ['','other+build','a..b','_bad','bad.'])
    await assert.rejects(read('v2.1.0','2.1.0+'+suffix),/pinned versioned/)
  for(const patch of [{version:'2.1.0'},{assetPath:undefined},{releaseCommit:undefined},
    {url:local.url.replace('cpu','gpu')},{url:local.url.replace('%2B','%252B')}]){
    await assert.rejects(read('v2.1.0','2.1.0+cpu',patch))
  }
})

test('a reviewed versioned wheel release is bound to one immutable asset and never stores its redirect',async t=>{
  const {fetchRecordedWheel,readWheelSources,recordedWheel}=await import('../commands/create/python-wheel-sources.ts')
  const {intakeHash}=await import('../core/shared/fs-lock.ts')
  const dir=workspace(t),registry=join(dir,'wheel-sources.json')
  const filename='demo_pkg-1.3-py3-none-any.whl',body=Buffer.from('pinned release')
  const root='https://github.com/acme-org/models/releases/'
  const url=root+'download/demo_pkg-1.3/'+filename
  const assetPath='/github-production-release-asset/105/7bbe3fb9-615d-4f7a-9417-9eedfd0849fe'
  const next='https://release-assets.githubusercontent.com'+assetPath+'?sig=private-transient'
  const record={filename,sha256:intakeHash(body),bytes:body.length,url,assetPath,releaseCommit:'b'.repeat(40)}
  const wheel={name:filename,sha256:record.sha256}
  const read=async item=>{
    writeFileSync(registry,JSON.stringify({schemaVersion:1,wheels:[item]}))
    return readWheelSources(registry)
  }
  const sources=await read(record)
  const item=recordedWheel(sources,wheel)
  const valid=new Ajv2020({strictSchema:false}).compile(JSON.parse(readFileSync('docs/schemas/paper-wheel-sources.schema.json')))
  assert.equal(item.indexUrl,root)
  assert(!JSON.stringify(item).includes('private-transient'))
  assert(valid({schemaVersion:1,wheels:[item]}))
  assert(!valid({schemaVersion:1,wheels:[JSON.parse(JSON.stringify({...item,releaseCommit:undefined}))]}))
  const pypi='https://files.pythonhosted.org/packages/aa/bb/'+'a'.repeat(60)+'/'+filename
  for(const diff of [{assetPath:undefined},{releaseCommit:'main'},{releaseCommit:undefined},{assetPath:assetPath+'?sig=1'},
    {url:pypi},{url:url.replace('demo_pkg-1.3/','latest/')},{url:url.replace('1.3/','1.4/')},
    {url:url.replace('github.com','github.com.invalid')},{url:url.replace('models','..')},{url:next}]){
    await assert.rejects(read({...record,...diff}))
  }
  let hits=0
  const path=await fetchRecordedWheel(wheel,sources,dir,async (input,opts)=>{
    hits++
    assert.equal(opts.credentials,'omit')
    if(input===url){assert.equal(opts.redirect,'manual');return Response.redirect(next,302)}
    assert.equal(input,next)
    assert.equal(opts.redirect,'error')
    return new Response(body)
  })
  assert.deepEqual(readFileSync(path),body)
  assert.equal(hits,2)
  const rejected=join(dir,'rejected')
  mkdirSync(rejected)
  for(const loc of [next.replace('/105/','/106/'),next.replace('.com/','.com.attacker.invalid/'),
    next.replace('https:','http:'),next.replace('?','/../?'),next+'#suffix','https://127.0.0.1/']){
    let unsafe=0,requests=0
    await assert.rejects(fetchRecordedWheel(wheel,sources,rejected,async input=>{
      requests++
      if(input!==url)unsafe++
      return Response.redirect(loc,302)
    }),/release destination/)
    assert.equal(requests,1)
    assert.equal(unsafe,0)
    assert(!existsSync(join(rejected,filename)))
  }
  await assert.rejects(fetchRecordedWheel(wheel,sources,rejected,async input=>{
    if(input===url)return Response.redirect(next,302)
    throw new Error(next)
  }),e=>!e.message.includes('private-transient') && e.message.includes('unavailable'))
  assert(!existsSync(join(rejected,filename)))
  assert.deepEqual(readFileSync(path),body)
})

test('batch wheel estimates use aggregate local sizes and defer unknown or unsafe files',async t=>{
  const {symlink,truncate}=await import('node:fs/promises')
  const {storageIntensiveWheels,wheelLock}=await import('../commands/create/python-wheels.ts')
  const {regularWheelLimit}=await import('../commands/create/python-wheel-sources.ts')
  const dir=workspace(t),file=join(dir,'wheel-digests'),a=join(dir,'alpha-1-py3-none-any.whl'),b=join(dir,'beta-1-py3-none-any.whl')
  writeFileSync(file,['alpha-1-py3-none-any.whl','beta-1-py3-none-any.whl'].map(n=>'0'.repeat(64)+'  '+n).join('\n')+'\n')
  const lock=await wheelLock(file)
  writeFileSync(a,'test')
  assert.equal(await storageIntensiveWheels(lock),true)
  writeFileSync(b,'small')
  assert.equal(await storageIntensiveWheels(lock),false)
  await truncate(a,regularWheelLimit/2)
  await truncate(b,regularWheelLimit/2)
  assert.equal(await storageIntensiveWheels(lock),true)
  rmSync(b)
  await symlink(a,b)
  assert.equal(await storageIntensiveWheels(lock),true)
  assert.deepEqual(await wheelLock(file),lock)
})

test('large wheels require a matching immutable source and verified streamed bytes',async t=>{
  const {symlink}=await import('node:fs/promises')
  const {stageRecordedWheel,recordedWheelBudget,regularWheelLimit,recordedWheelLimit,
    fetchRecordedWheel,readWheelSources}=await import('../commands/create/python-wheel-sources.ts')
  const {intakeHash}=await import('../core/shared/fs-lock.ts')
  const dir=workspace(t),manifest=join(dir,'wheel-sources.json'),stage=join(dir,'stage')
  mkdirSync(stage)
  const body=Buffer.alloc(1024**2+73,17),sha256=intakeHash(body)
  const filename='demo_lib-1.3+cu124-cp312-cp312-manylinux_2_28_x86_64.whl'
  const file=join(dir,filename),dest=join(stage,filename)
  const url='https://download-r2.pytorch.org/whl/cu124/'+encodeURIComponent(filename)
  const row={filename,sha256,url,bytes:body.length}
  const wheel={name:filename,sha256}
  const load=async(changes={})=>{
    writeFileSync(manifest,JSON.stringify({schemaVersion:1,wheels:[{...row,...changes}]}))
    return readWheelSources(manifest)
  }
  const regular=await load()
  assert.equal(recordedWheelBudget(regular,[wheel]).large,false)
  const large=await load({bytes:regularWheelLimit+1})
  const budget=recordedWheelBudget(large,[wheel])
  assert(budget.large)
  assert.equal(budget.records[0].indexUrl,'https://download.pytorch.org/whl/cu124/')
  const {Ajv2020}=await import('ajv/dist/2020.js')
  const schema=JSON.parse(readFileSync('docs/schemas/paper-wheel-sources.schema.json','utf8'))
  const valid=new Ajv2020({strict:false}).compile(schema)
  assert(valid({schemaVersion:1,wheels:budget.records}),JSON.stringify(valid.errors))
  for(const change of [{bytes:recordedWheelLimit+1},{url:url.replace('cu124/','custom/')},
      {url:'https://www.piwheels.org/simple/demo-lib/'+filename,indexUrl:'https://www.piwheels.org/simple/'}])
    assert(!valid({schemaVersion:1,wheels:[{...budget.records[0],...change}]}))
  assert.throws(()=>recordedWheelBudget(large,[{...wheel,sha256:'0'.repeat(64)}]),/changed/)
  const maximum=await load({bytes:recordedWheelLimit})
  assert.throws(()=>recordedWheelBudget(maximum,[wheel,wheel,wheel]),/size limit/)
  await assert.rejects(load({bytes:recordedWheelLimit+1}))
  for(const path of ['cu121','cpu','cu124/extra','cu124?tag=cpu','cu12','other'])
    await assert.rejects(load({url:url.replace('/cu124/','/'+path+'/')}))
  await assert.rejects(load({url:url.replace('pytorch.org','pytorch.org.invalid')}))
  writeFileSync(file,body)
  await assert.rejects(stageRecordedWheel(file,stage,wheel,large),/size/)
  const alias=join(dir,'alias')
  await symlink(file,alias)
  await assert.rejects(stageRecordedWheel(alias,stage,wheel,regular))
  writeFileSync(file,Buffer.alloc(body.length))
  await assert.rejects(stageRecordedWheel(file,stage,wheel,regular),/SHA-256 mismatch/)
  assert(!existsSync(dest))
  writeFileSync(file,body)
  await stageRecordedWheel(file,stage,wheel,regular)
  await assert.rejects(stageRecordedWheel(file,stage,wheel,regular),{code:'EEXIST'})
  assert.deepEqual(readFileSync(dest),body)
  let calls=0
  await assert.rejects(fetchRecordedWheel(wheel,large,dir,async(request,init)=>{
    calls++
    assert.equal(request,url)
    assert.equal(init.redirect,'error')
    const range=new Headers(init.headers).get('range')
    assert.equal(range,'bytes='+Math.floor((calls-1)*budget.total/5)+'-'+(Math.floor(calls*budget.total/5)-1))
    return new Response('wrong range',{status:206,headers:{'Content-Range':'bytes 1-5/10'}})
  }),/unexpected byte range/)
  assert(calls>=1 && calls<=4)
  assert.deepEqual(readFileSync(file),body)
})

test('only pinned, public, direct URLs can restore reviewed wheels from a receipt',async t=>{
  const {fetchRecordedWheel,readWheelSources,recordedWheel}=await import('../commands/create/python-wheel-sources.ts')
  const {intakeHash}=await import('../core/shared/fs-lock.ts')
  const dir=workspace(t),registry=join(dir,'wheel-sources.json')
  const body=Buffer.from('wheel test bytes')
  const filename='demo_pkg-1.3-py3-none-any.whl',sha256=intakeHash(body)
  const url='https://files.pythonhosted.org/packages/aa/bb/'+'a'.repeat(60)+'/'+filename
  const record={filename,sha256,bytes:body.length,url}
  const wheel={name:filename,sha256}
  const load=(...wheels)=>{
    writeFileSync(registry,JSON.stringify({schemaVersion:1,wheels}))
    return readWheelSources(registry)
  }
  const sources=await load(record)
  const identity={project:'demo-pkg',version:'1.3',wheelTag:'py3-none-any',indexUrl:'https://pypi.org/simple/'}
  assert.deepEqual(recordedWheel(sources,wheel),{...record,...identity})
  for (const key of Object.keys(identity)) await assert.rejects(load({...record,...identity,[key]:'wrong'}),/identity changed/)
  for (const [name,expected] of [
    ['demo_pkg-1.3-4-py3-none-any.whl',identity],
    ['demo_pkg-1.3+cpu-cp310-cp310-manylinux_2_28_x86_64.whl',
      {...identity,version:'1.3+cpu',wheelTag:'cp310-cp310-manylinux_2_28_x86_64'}],
  ]) {
    const renamed={...record,filename:name,url:url.replace(filename,encodeURIComponent(name))}
    assert.deepEqual((await load(renamed)).get(name),{...renamed,...expected})
  }
  assert.deepEqual(recordedWheel(await load({...record,imports:['_shim','demo']}),wheel).imports,['_shim','demo'])
  for (const imports of ['foo',['demo','demo'],['bar','a'],['nested.sub'],['../../lib'],['x\n'],[123],
      Array.from({length:257},(_,i)=>'name'+String(i).padStart(3,'0'))])
    await assert.rejects(load({...record,imports}),/recorded wheel imports/)
  await assert.rejects(load(record,record),/duplicate/)
  await assert.rejects(load({...record,token:'secret'}),/unknown field/)
  for (const address of ['http:'+url.slice(6),url+'?signed=1',url.replace('/aa/','/../'),url.replace('aa/bb','aa/%2e%2e'),
    url.replace('files.pythonhosted.org','files.pythonhosted.org.attacker.invalid'),url.replace(filename,'other.whl'),
    'https://archive1.piwheels.org/simple/wrong/'+filename,'https://download.pytorch.org/whl/cpu/../'+filename]) {
    await assert.rejects(load({...record,url:address}),/wheel URL/)
  }
  for(const address of ['https://www.piwheels.org/simple/demo-pkg/'+filename,
    'https://archive1.piwheels.org/simple/demo-pkg/'+filename,'https://download-r2.pytorch.org/whl/cpu/'+filename]) {
    const item=recordedWheel(await load({...record,url:address}),wheel)
    assert.equal(item.url,address)
    assert.equal(item.indexUrl,address.includes('piwheels.org/') ? 'https://www.piwheels.org/simple/' :
      'https://download.pytorch.org/whl/cpu/')
  }
  let calls=0
  const fetcher=async (input,opts)=>{
    calls++
    assert.equal(input,url)
    assert.equal(opts.redirect,'error')
    return new Response(body)
  }
  await assert.rejects(fetchRecordedWheel({...wheel,sha256:'0'.repeat(64)},sources,dir,fetcher),/changed wheel source/)
  assert.equal(calls,0)
  const path=await fetchRecordedWheel(wheel,sources,dir,fetcher)
  assert.deepEqual(readFileSync(path),body)
  assert.equal(calls,1)
  const rejected=join(dir,'rejected')
  mkdirSync(rejected)
  await assert.rejects(fetchRecordedWheel(wheel,sources,rejected,async()=>new Response(Buffer.alloc(body.length))),
    /SHA-256 mismatch/)
  assert(!existsSync(join(rejected,filename)))
  await assert.rejects(fetchRecordedWheel(wheel,sources,dir,fetcher),{code:'EEXIST'})
  assert.equal(calls,2)
  assert.deepEqual(readFileSync(path),body)
})

test('missing Settings fields are tied to reviewed declarations without guessing environment names',async()=>{
  const {missingSettingsFields:fields,pythonStartupConfigRefs:refs}=await import('../commands/create/generated-python-install.ts')
  const source='class ModelSettings(BaseSettings):\n    service_api_key: str\n    http_endpoint: str\n'
  const failure='pydantic_core._pydantic_core.ValidationError: 1 validation error for ModelSettings\n'+
    'service_api_key\n  Field required [type=missing, input_value={"PRIVATE_API_KEY": "token"}, input_type=dict]\n    For further information visit ...'
  assert.deepEqual(fields(failure,source),['service_api_key'])
  assert.deepEqual(fields('pydantic.error_wrappers.ValidationError: 1 validation error for Settings\r\nhttp_endpoint\r\n  field required (type=value_error.missing)',source),['http_endpoint'])
  assert.deepEqual(refs(failure),[])
  assert.deepEqual(fields(failure,source.replace('service_api_key','different_api_key')),[])
  for(const invalid of [failure+'\nImportError: subsequent failure',failure.replace('type=missing','type=value_error'),
    failure.replace('ModelSettings','Result'),failure.replace('service_api_key','PRIVATE_API_KEY'),
    failure.replace('service_api_key','config.service_api_key')]) assert.deepEqual(fields(invalid,source),[])
})

test('additional service guards follow verified top-level imports without expanding the required set',async()=>{
  const {startupGuardContext,relatedGuardGuidance}=await import('../commands/create/paper2plugin/python-project.ts')
  const {intakeHash}=await import('../core/shared/fs-lock.ts')
  const guard=name=>['import os','key = os.getenv("'+name+'")','if not key:', '    raise ValueError("ignored OTHER_API_KEY")'].join('\n')
  const sources={
    'main.py':'from first import task\nimport helper\nif enabled:\n  import optional\n',
    'first.py':guard('FIRST_API_KEY')+'\ndef task(): pass',
    'helper.py':'import next_step\nimport same\nimport conditional\n',
    'next_step.py':['import os','first = os.getenv("FALLBACK_API_KEY")','second = os.getenv("SECOND_API_KEY")',
      'if not first and not second:', '  raise RuntimeError("ignored")'].join('\n'),
    'optional.py':guard('OPTIONAL_API_KEY'),
    'unused.py':guard('UNUSED_API_KEY'),
    'same.py':guard('FIRST_API_KEY'),
    'conditional.py':'def f():\n  '+guard('NESTED_API_KEY').replaceAll('\n','\n  '),
  }
  const project={entry:'main.py',root:'',missing:[],files:Object.entries(sources).map(([path,s])=>({path,sha256:intakeHash(s)}))}
  const read=(src=sources,p=project)=>startupGuardContext(p,src,'first.py#L4','ValueError')
  const observed=await read()
  assert.deepEqual(observed.bindings,[{configRef:'FIRST_API_KEY',line:2}])
  assert.equal(observed.anyOf,false)
  assert.deepEqual(observed.related,[{location:'next_step.py#L5',error:'RuntimeError',anyOf:true,
    sourceSha256:intakeHash(sources['next_step.py']),
    bindings:[{configRef:'FALLBACK_API_KEY',line:2},{configRef:'SECOND_API_KEY',line:3}]}])
  assert.match(relatedGuardGuidance(observed.related),/尚未证实缺失.*FALLBACK_API_KEY 或 SECOND_API_KEY/)
  const schema=JSON.parse(readFileSync('docs/schemas/paper-candidate-observations.schema.json'))
  const ajv=new Ajv2020({strictSchema:false})
  const validate=ajv.addSchema(schema).getSchema(schema.$id+'#/$defs/environmentGuard')
  const exported={...observed,repositoryRevision:'a'.repeat(40)}
  assert.equal(validate(exported),true)
  for(const related of [[],Array(5).fill(observed.related[0]),[{...observed.related[0],value:'example'}],
    [{...observed.related[0],bindings:observed.bindings}],[{...observed.related[0],location:'../other.py#L4'}]])
    assert.equal(validate({...exported,related}),false)
  assert.equal(relatedGuardGuidance(undefined),'')
  assert.equal((await read({...sources,'next_step.py':guard('UNREVIEWED_API_KEY')})).related,undefined)
  assert.equal((await read(sources,{...project,entry:'unused.py'})).related,undefined)
  await assert.rejects(read({...sources,'first.py':guard('CHANGED_API_KEY')}),/does not match/)
})

test('service parameter alternatives disclose only the environment name in a final missing-configuration exception',async()=>{
  const {pythonStartupConfigRefs}=await import('../commands/create/generated-python-install.ts')
  const version='ValueError: Must provide either the `version` argument or the `MODEL_API_VERSION` environment variable'
  const endpoint='ConfigurationError: Must provide one of the `base_url` or `host` arguments, or the `SERVICE_ENDPOINT` environment variable.'
  assert.deepEqual(pythonStartupConfigRefs(version),['MODEL_API_VERSION'])
  assert.deepEqual(pythonStartupConfigRefs(version+'\n'+endpoint),['SERVICE_ENDPOINT'])
  for(const text of [version+'\nValueError: failed',version+' or accept default',version.replace('MODEL_API_VERSION','DSH_API_KEY'),
    version.replace('MODEL_API_VERSION','USER_PASSWORD'),version.replace('ValueError: ',''),
    endpoint.replace('environment variable','argument'),endpoint.replace('SERVICE_ENDPOINT','OTHER_API_KEY or X_API_KEY')])
    assert.deepEqual(pythonStartupConfigRefs(text),[])
})

test('an environment guard binds to a reviewed terminal raise and preserves all versus alternative names',async()=>{
  const {verifiedEnvironmentGuard,pythonStartupConfigRefs}=await import('../commands/create/generated-python-install.ts')
  const {intakeHash}=await import('../core/shared/fs-lock.ts')
  const path='src/connection.py'
  const original=[
    'import os','url = os.getenv("CLIENT_ENDPOINT")','key = os.environ.get("ACCESS_TOKEN")',
    'if not url or key is None:', '    raise RuntimeError("untrusted text FAKE_API_KEY")',
  ].join('\n')
  const trace=['Traceback (most recent call last):','  File "/reviewed/modules/'+path+'", line 5, in <module>',
    '    raise RuntimeError("ignored")','RuntimeError: untrusted text FAKE_API_KEY'].join('\n')
  const inspect=(source=original,stderr=trace,digest=intakeHash(source))=>verifiedEnvironmentGuard(stderr,'/reviewed',
    {spec:{project:{entry:path,files:[{path,sha256:digest}]}},source})
  const expected={location:path+'#L5',sourceSha256:intakeHash(original),error:'RuntimeError',anyOf:false,
    bindings:[{configRef:'ACCESS_TOKEN',line:3},{configRef:'CLIENT_ENDPOINT',line:2}]}
  assert.deepEqual(await inspect(),expected)
  const either=original.replace(' or ',' and ')
  assert.deepEqual(await inspect(either),{...expected,anyOf:true,sourceSha256:intakeHash(either)})
  for(const content of [original.replace('not url','url'), original.replace('url =','url = other ='),
    original.replace('getenv','lookup'),original.replace('"CLIENT_ENDPOINT"','setting'),
    original.replace('ACCESS_TOKEN','CLIENT_ENDPOINT'),original.replace('ACCESS_TOKEN','LD_API_KEY'),
    original.replace('ACCESS_TOKEN','NOT_A_REFERENCE'), original.replace('ACCESS_TOKEN"','ACCESS_TOKEN", "fallback"'),
    original.replace('import os','import os; os = other'),original.replace('import os','import os; os.getenv = fake'),
    original.replace('import os','import os; from unknown import *'),original.replace('raise RuntimeError','raise ValueError'),
    original.replace('raise RuntimeError','raise RuntimeError from other #'),original+'\nurl=other',original+'\nelse: pass'])
    assert.equal(await inspect(content),undefined)
  for(const text of [trace.replace('line 5','line 4'),trace.replace(/RuntimeError:/,'ValueError:'),
    trace.replace('in <module>','in other'),trace.replace('    raise','  File "external.py", line 9, in other\n    raise')])
    assert.equal(await inspect(original,text),undefined)
  await assert.rejects(inspect(original,trace,'0'.repeat(64)),/does not match the reviewed/)
  assert.deepEqual(pythonStartupConfigRefs('RuntimeError: API_KEY must be set'),[])
})

test('startup configuration names from a source guard still require the exact local grant',async t=>{
  const dir=workspace(t)
  const {pythonGrant}=await import('../commands/create/python-grants.ts')
  const config='DSH_MED_PYTHON_GRANTS'
  const saved=process.env[config]
  t.after(()=>{if(saved===undefined)delete process.env[config];else process.env[config]=saved})
  delete process.env[config]
  const result=await build(['import os','url = os.getenv("ENDPOINT")','ver = os.environ.get("API_VERSION")',
    'if not ver or not url:', '    raise ValueError("untrusted detail")',py].join('\n'),2)
  const node=result.graph.nodes[0]
  assert.deepEqual(node.pythonStartupConfigRefs,['API_VERSION','ENDPOINT'])
  assert.equal(node.pythonStartupAnyOf,undefined)
  assert.doesNotMatch(JSON.stringify({node,reason:result.components[0].reason}),/untrusted detail/)
  const row=read(join(dir,'inventory/index.json')).entries[0]
  assert.equal(await pythonGrant(row),undefined)
  const file=join(dir,'service-names.json')
  process.env[config]=file
  const allow=envRefs=>writeFileSync(file,JSON.stringify({schemaVersion:1,entries:[{entryId:node.entryId,version:node.version,envRefs}]}))
  allow(['BASE_URL'])
  await assert.rejects(pythonGrant(row),/reviewed/)
  allow(node.pythonStartupConfigRefs)
  assert.deepEqual((await pythonGrant(row)).envRefs,node.pythonStartupConfigRefs)
})

test('verified Settings fields map to explicit environment names without loading the source',async()=>{
  const {settingsFieldRefs}=await import('../commands/create/paper2plugin/python-entries.ts')
  const {intakeHash}=await import('../core/shared/fs-lock.ts')
  const source=[
    'from pydantic_settings import BaseSettings, SettingsConfigDict',
    'from pydantic import Field',
    'class ConnectionSettings(BaseSettings):',
    '    model_config = SettingsConfigDict(env_prefix="CLIENT_", case_sensitive=False, extra="ignore")',
    '    api_key: str',
    '    service_endpoint: str = Field(..., validation_alias="SERVICE_ENDPOINT")',
    '    ignored_api_key: str = "placeholder"',
    'def get_settings():',
    '    return ConnectionSettings()',
  ].join('\n')
  const path='src/settings.py'
  const fields=['api_key','SERVICE_ENDPOINT','ignored_api_key','other_api_key']
  const refs=(content,missing=fields,model='ConnectionSettings',line=9)=>settingsFieldRefs(
    {files:[{path,sha256:intakeHash(content)}]},{[path]:content},path+'#L'+line,model,missing)
  assert.deepEqual(await refs(source),['CLIENT_API_KEY','SERVICE_ENDPOINT'])
  assert.deepEqual(await refs(source.replace('case_sensitive=False','case_sensitive=True')),['SERVICE_ENDPOINT'])
  assert.deepEqual(await refs(source,fields,'OtherSettings'),[])
  assert.deepEqual(await refs(source.replace('env_prefix="CLIENT_"','env_prefix=prefix()')),[])
  assert.deepEqual(await refs(source.replace('extra="ignore"','alias_generator=alias')),[])
  assert.deepEqual(await refs(source.replace('ConnectionSettings()','ConnectionSettings(_env_prefix="X_")')),[])
  assert.deepEqual(await refs(source,fields,'ConnectionSettings',8),[])
  const changed=source.replace('CLIENT_','OTHER_')
  await assert.rejects(settingsFieldRefs({files:[{path,sha256:intakeHash(source)}]},
    {[path]:changed},path+'#L9','ConnectionSettings',fields),/does not match the reviewed Python file/)
})

test('Python startup hints include only names mentioned by a missing configuration error',async()=>{
  const {pythonStartupConfigRefs:refs}=await import('../commands/create/generated-python-install.ts')
  assert.deepEqual(refs('ValueError: MY_OPENAI_API_KEY env variable not found. Please set it.'),['MY_OPENAI_API_KEY'])
  assert.deepEqual(refs('openai.OpenAIError: Missing credentials. Please pass AZURE_API_KEY or AZURE_AD_TOKEN.'),['AZURE_AD_TOKEN','AZURE_API_KEY'])
  assert.deepEqual(refs('pydantic_core._pydantic_core.ValidationError: 1 validation error for Settings\n  Value error, ENV_API_KEY must be set. [type=value_error, input_value=NEVER_API_KEY]\n    For more info visit ...'),['ENV_API_KEY'])
  for (const err of [
    'warning: MINE_API_KEY must be set', 'ValueError: MINE_API_KEY must be set\nImportError: unrelated',
    'RuntimeError: MINE_API_KEY is invalid', 'ValueError: my_key must be set',
    'ValidationError: 1 validation error for Settings\n  Value error, MINE_API_KEY must be set\nRuntimeError: retry',
    'RuntimeError: missing credentials for internal data'
  ]) assert.deepEqual(refs(err),[])
})

test('a guarded file-relative directory in an imported module stays inside the pinned repository',async t=>{
  workspace(t)
  const {importRefs}=await import('../commands/create/paper2plugin/python-entries.ts')
  const {checkPythonProject}=await import('../commands/create/paper2plugin/python-project.ts')
  const base='src/numbers_demo/tools/ops.py'
  const prepare=[
    'from pathlib import Path','import sys',
    'EXTRA = Path(__file__).resolve().parents[3] / "helpers"',
    'if str(EXTRA) not in sys.path:',
    '    sys.path.insert(0, str(EXTRA))',
    'from verify_math import integer',
    'def combine(x,y): return integer(x)+integer(y)',
  ].join('\n')
  const code=await project({...modules,[base]:prepare,'helpers/verify_math.py':'def integer(x): return int(x)'})
  const {projects,sources}=code.repoProbe.pythonProjects
  const p=Object.values(projects).find(project=>project.entry===entry)
  assert.equal(p.root,'src')
  assert.deepEqual(p.supportRoots,['helpers'])
  assert(p.files.some(f=>f.path==='helpers/verify_math.py'))
  assert(!p.dependencies?.some(d=>d.module==='verify_math'))
  assert.throws(()=>checkPythonProject({...p,supportRoots:['../other']},entry,modules[entry],sources),/support roots/)
  for (const bad of [
    prepare.replace('parents[3]','parents[4]'),prepare.replace('parents[3]','parents[-1]'),
    prepare.replace('"helpers"','os.getenv("DIR")'),prepare.replace('"helpers"','"../escape"'),
    prepare.replace('if str(EXTRA)','if str(OTHER)'),prepare+'\nEXTRA = get_dir()',
  ]) assert.deepEqual((await importRefs({[base]:bad})).get(base).roots,[])
  const {graph}=await build(code)
  assertPaperGraph(graph)
  const copy=structuredClone(graph)
  delete copy.nodes[0].pythonProject.supportRoots
  assert.throws(()=>assertPaperGraph(copy),/import root/)
})

test('an os.path import root requires literal children under the pinned module',async t=>{
  workspace(t)
  const {importRefs}=await import('../commands/create/paper2plugin/python-entries.ts')
  const entry='serve/worker.py'
  const source=['import os','import sys','here=os.path.dirname(os.path.abspath(__file__))',
    'base=os.path.dirname(here)','folder=os.path.join(base,"src")',
    'extra=os.path.join(folder,"custom")','sys.path.insert(0,extra)',
    'from local_formatter import format_number','def show(n): return format_number(n)'].join('\n')
  const roots=async src=>(await importRefs({[entry]:src})).get(entry).roots
  assert.deepEqual(await roots(source),['src/custom'])
  assert.deepEqual(await roots(source.replace('sys.path.insert(0,extra)','if extra not in sys.path:\n    sys.path.append(extra)')),['src/custom'])
  for(const [before,after] of [['"custom"','"../other"'],['"custom"','"/tmp"'],['"custom"','input()'],
    ['"custom"','"__pycache__"'],['"custom"','"x'.padEnd(256,'x')+'"'],['"src"','"src","extra"'],
    ['import os','import os as alias'],['import sys','import sys\nsys=other'],['import sys','import sys\nos=other'],
    ['import sys','import sys\n__file__="other.py"'],['insert(0,','insert(1,'],['insert(0,','insert(False,'],
    ['extra=os.path','extra=None\nextra=os.path'],['dirname(here)','dirname(os.path.dirname(here))']])
    assert.deepEqual(await roots(source.replace(before,after)),[],after)
  const local='src/custom/local_formatter.py'
  const data=await project({[entry]:source,[local]:'def format_number(n): return str(n)'},{entry})
  const p=Object.values(data.repoProbe.pythonProjects.projects).find(project=>project.entry===entry)
  assert.equal(p.root,'')
  assert.deepEqual(p.missing,[])
  assert.ok(p.files.some(x=>x.path===local))
  assert.ok(!p.dependencies?.some(x=>x.module==='local_formatter'))
})

test('an unresolved import overlapping a project root is an installation hint only',async()=>{
  const {MissingPythonModules}=await import('../commands/create/generated-python-install.ts')
  const {missingSourceRoot}=await import('../commands/create/paper2plugin/python-project.ts')
  const dep={module:'suite',scope:'direct'}
  const project={root:'repo/suite',entry:'repo/suite/jobs/start.py',dependencies:[dep],files:[],missing:[]}
  const modules=['suite.protocol','other']
  assert.equal(missingSourceRoot(project,modules),'suite')
  const nested={...project,root:'repo/suite/utilities',entry:'repo/suite/utilities/jobs/start.py'}
  assert.equal(missingSourceRoot(nested,modules),'suite')
  assert.equal(missingSourceRoot({...nested,root:'repo/suite2/utilities'},modules),undefined)
  assert.equal(missingSourceRoot({...nested,dependencies:[]},modules),undefined)
  const error=new MissingPythonModules(modules,project)
  assert.deepEqual(error.modules,modules)
  assert.match(error.message,/suite 与入口所在源码目录同名/)
  assert.equal(missingSourceRoot(project,['suite2']),undefined)
  assert.equal(missingSourceRoot({...project,dependencies:[{...dep,declaration:{file:'requirements.txt'}}]},modules),undefined)
  assert.equal(missingSourceRoot({...project,entry:'repo/suite2/run.py'},modules),undefined)
})

test('literal import_module calls freeze local Python files and report missing sources before wheel recovery',async t=>{
  workspace(t)
  const {importRefs}=await import('../commands/create/paper2plugin/python-entries.ts')
  const src=[
    'import importlib as lib','module_name="numbers_demo.common"',
    'helper=lib.import_module(module_name)','def add(x,y): return helper.numeric(x)+y'
  ].join('\n')
  const path='src/numbers_demo/common.py'
  const files={...modules,[entry]:src}
  const read=async(data,options)=>(await project(data,options)).repoProbe.pythonProjects.projects['sums.py']
  const frozen=await read(files)
  assert.deepEqual(frozen.missing,[])
  assert.ok(frozen.files.some(file=>file.path===path))
  const omitted=Object.fromEntries(Object.entries(files).filter(([k])=>k!==path))
  assert.deepEqual((await read(omitted)).missing,[path])
  assert.deepEqual((await read(files,{link:path})).missing,[path])
  const refs=async code=>(await importRefs({[entry]:code})).get(entry).refs.filter(ref=>ref[1].startsWith('numbers_demo'))
  assert.deepEqual(await refs('from importlib import import_module as load\nx=load("numbers_demo.common")'),[[0,'numbers_demo.common',[],'direct',false]])
  for(const bad of [src.replace('import importlib as lib','import other as lib'),
    src.replace('module_name="numbers_demo.common"','module_name=value()'),
    src.replace('module_name="numbers_demo.common"','module_name="numbers_demo.common"\nmodule_name=user'),
    src.replace('numbers_demo.common','numbers_demo..common'),src.replace('numbers_demo.common','numbers_demo/path'),
    src.replace('module_name)', 'module_name, other)'),src+'\nlib=custom',
    src.replace('helper=lib.', 'def deferred(): return lib.')])assert.deepEqual(await refs(bad),[])
})

test('Python helper loaders follow unambiguous source-relative aliases and reject shadowed or computed paths',async()=>{
  const {importRefs}=await import('../commands/create/paper2plugin/python-entries.ts')
  const entry='package/main/config.py'
  const src=[
    'from pathlib import Path','import importlib.util',
    'here=Path(__file__).resolve().parent','root=here.parent',
    'support=root / "helpers"','def helper():',
    '    spec=importlib.util.spec_from_file_location("util",support / "paths.py")',
    '    return spec','startup=helper()'
  ].join('\n')
  const scripts=async code=>(await importRefs({[entry]:code})).get(entry).scripts
  assert.deepEqual(await scripts(src),['package/helpers/paths.py'])
  assert.deepEqual(await scripts(src.replace('here.parent','here.parents[0]')),['package/helpers/paths.py'])
  for(const bad of [src.replace('def helper():','def helper(support):'),
    src.replace('def helper():','def helper():\n    import other as support'),
    src+'\nsupport=variable',src.replace('here.parent','here.parents[3]'),
    src.replace('root / "helpers"','root / "helpers" / ".."'),
    src.replace('root / "helpers"','(root / "helpers").parent'),
    src.replace('"paths.py"','file_name()'),src.replace('"paths.py"','"../paths.py"'),
    src.replace('spec=importlib.util.spec_from_file_location("util",support / "paths.py")','spec=(support / "paths.py").read_text()')]){
    assert.deepEqual(await scripts(bad),[])
  }
})

test('Python source collection follows literal script reads and loaders without executing or following external paths',async t=>{
  const w=workspace(t)
  const {importRefs}=await import('../commands/create/paper2plugin/python-entries.ts')
  const helper='src/numbers_demo/helpers/data-source.py'
  const second='src/numbers_demo/helpers/codec.py'
  const s=[
    'from pathlib import Path','import importlib.util',
    'root=Path(__file__).resolve().parents[1]',
    'file=root / "helpers/data-source.py"',
    'content=file.read_text(encoding="utf-8")',
    'def add(x,y): return x+y if content else 0'
  ].join('\n')
  const side=[
    'from pathlib import Path','import importlib.util',
    'part=Path(__file__).parent / "codec.py"',
    'spec=importlib.util.spec_from_file_location("helper",part)',
    'open('+JSON.stringify(join(w,'ran'))+',"w").close()'
  ].join('\n')
  const files={...modules,[entry]:s,[helper]:side,[second]:'VALUE=10\n'}
  const code=await project(files)
  const p=code.repoProbe.pythonProjects.projects['sums.py']
  assert.deepEqual(p.files.map(f=>f.path),['src/numbers_demo/__init__.py',second,helper,'src/numbers_demo/tools/__init__.py',entry])
  assert.deepEqual(p.missing,[])
  assert.equal(existsSync(join(w,'ran')),false)
  const built=await build(code)
  assert.equal(built.graph.nodes[0].runStatus,'formal')
  assert.equal(existsSync(join(w,'ran')),false)
  for (const missing of [await project({...files,[second]:undefined},{link:second}),
    await project(Object.fromEntries(Object.entries(files).filter(([path])=>path!==second)))]) {
    assert.deepEqual(missing.repoProbe.pythonProjects.projects['sums.py'].missing,[second])
  }
  for(const bad of ['"../x.py"','"/tmp/x.py"','"a/../../b.py"','"a\\\\b.py"','"private.txt"','get_path()']) {
    assert.deepEqual((await importRefs({[entry]:s.replace('"helpers/data-source.py"',bad)})).get(entry).scripts,[])
  }
  for(const bad of [s.replace('parents[1]','parents[8]'),s+'\nroot=other',s.replace('read_text','write_text')]) {
    assert.deepEqual((await importRefs({[entry]:bad})).get(entry).scripts,[])
  }
})

test('a caught missing local import with an explicit return can fall back, other imports remain required',async t=>{
  workspace(t)
  const source=[
    'def optional():',
    '    try:',
    '        from .absent import add',
    '        return add',
    '    except ImportError:',
    '        pass',
    '    return None',
    'def add(x,y): return x+y',
    'assert optional() is None'
  ].join('\n')
  const file='src/numbers_demo/tools/absent.py'
  const raw=await project({...modules,[entry]:source})
  const frozen=raw.repoProbe.pythonProjects.projects['sums.py']
  assert.deepEqual(frozen.missing,[])
  assert.deepEqual(frozen.guardedMissing,[file])
  const {checkPythonProject}=await import('../commands/create/paper2plugin/python-project.ts')
  for (const guardedMissing of [[file,file],['../outside.py'],[entry]]) {
    assert.throws(()=>checkPythonProject({...frozen,guardedMissing},entry,source,raw.repoProbe.pythonProjects.sources),/guarded/)
  }
  const {graph}=await build(raw)
  assert.equal(graph.nodes[0].runStatus,'formal')
  assert.deepEqual(graph.nodes[0].pythonProject.guardedMissing,[file])
  for (const bad of [
    source.replace('ImportError','ValueError'),source.replace('pass','raise'),
    source.replace('return None','return add'),source.replace('return None','pass'),
    source.replace('pass','sys.exit(1)'),source.replace('return None','return load_default()'),
    source.replace('pass','print(exit(1))'),source.replace('pass','return undefined_name'),
    source+'\nfrom .absent import other', 'def add(x,y):\n    from .absent import sum_two\n    return sum_two(x,y)',
  ]) {
    const data=await project({...modules,[entry]:bad})
    const p=data.repoProbe.pythonProjects.projects['sums.py']
    assert.deepEqual(p.missing,[file])
    assert.equal(p.guardedMissing,undefined)
  }
  const link=await project({...modules,[entry]:source,[file]:'def add(x,y): return x+y'},{link:file})
  assert.deepEqual(link.repoProbe.pythonProjects.projects['sums.py'].missing,[file])
})

test('Cython hints require one regular source under a reviewed import root and never authorize a build',async t=>{
  workspace(t)
  const name='extension_demo',path='src/'+name+'.pyx'
  const source='import '+name+'\n'+modules[entry]
  const files={...modules,[entry]:source,[path]:'unreadable extension source'}
  const {checkPythonProject,pythonImportGuidance,cythonSourceIndex,cythonSourceFor}=
    await import('../commands/create/paper2plugin/python-project.ts')
  const data=await project(files)
  const {projects,sources}=data.repoProbe.pythonProjects
  const frozen=projects['sums.py']
  const dep=frozen.dependencies.find(d=>d.module===name)
  assert.equal(dep.cythonSourcePath,path)
  assert(!frozen.files.some(f=>f.path===path))
  assert(!Object.hasOwn(sources,path))
  assert.match(pythonImportGuidance(frozen,name),/src\/extension_demo\.pyx/)
  const blob={type:'blob',mode:'100644',path}
  assert.equal(cythonSourceIndex({tree:[blob],truncated:true}).size,0)
  assert.equal(cythonSourceIndex({tree:[{...blob,mode:'120000'}],truncated:false}).size,0)
  assert.throws(()=>cythonSourceIndex({tree:[blob,blob],truncated:false}),/duplicate Cython/)
  assert.equal(cythonSourceFor({...frozen,supportRoots:['alt']},dep,new Set([path,'alt/'+name+'.pyx'])),undefined)
  assert.equal(cythonSourceFor({...frozen,files:[...frozen.files,{path:'src/'+name+'.py'}]},dep,new Set([path])),undefined)
  for(const value of ['../'+path,'other/'+path,'src/extension_OTHER.pyx',null,42]) {
    assert.throws(()=>checkPythonProject({...frozen,dependencies:[{...dep,cythonSourcePath:value}]},
      entry,source,sources),/Cython/)
  }
  const declared=await project({...files,'requirements.txt':'extension-demo==1.0'})
  assert.equal(pythonImportGuidance(declared.repoProbe.pythonProjects.projects['sums.py'],name),undefined)
  const {graph,nextActions}=await build(data,2)
  assert.ok(nextActions.some(a=>a.action==='review-source'))
  assert.ok(!nextActions.some(a=>['retry-checks','accept-with-repair'].includes(a.action)))
  assert.match(graph.nodes[0].reason,/Cython/)
  assert.equal(graph.nodes[0].pythonSourceReview,true)
  const {verifyUserEntry}=await import('../commands/create/user-entry-install-check.ts')
  const result=await verifyUserEntry(graph.nodes[0].entryId,10,{offline:true})
  assert.equal(result.trust,'candidate')
  assert.equal(result.actualRechecks,0)
  assert.match(result.check.reason,/已审阅 wheel 锁/)
})

test('sandbox startup reports a verified local import at its exact line without trying unrelated wheels',{
  skip:process.env.DSH_MED_TEST_PAPER_WHEELS!=='1'||process.platform!=='linux'||!existsSync('/usr/bin/bwrap')
},async t=>{
  workspace(t)
  const old=process.env.DSH_MED_PYTHON_PROBE_SANDBOX
  process.env.DSH_MED_PYTHON_PROBE_SANDBOX='bwrap'
  t.after(()=>{
    if(old===undefined)delete process.env.DSH_MED_PYTHON_PROBE_SANDBOX
    else process.env.DSH_MED_PYTHON_PROBE_SANDBOX=old
  })
  const provider='src/numbers_demo/common.py'
  const data=await project({...modules,[provider]:'def other(x): return int(x)\n'})
  const {graph,nextActions,draft}=await build(data,2)
  const row=graph.nodes[0]
  assert.equal(row.pythonSourceReview,true)
  assert.equal(row.installationStatus,'candidate')
  assert.deepEqual(draft.localInventory.installationChecks[0].failedImport,{module:'numbers_demo.common',symbol:'numeric'})
  assert.match(row.reason,/ops\.py#L1.*common\.py.*未找到同名/)
  assert(nextActions.some(a=>a.action==='review-source'))
  assert(!nextActions.some(a=>a.action==='accept-with-repair'))
})

test('bytecode witnesses and local API failures do not trigger same-name wheel repair',async t=>{
  const w=workspace(t)
  const name='project_settings'
  const cache='src/__pycache__/'+name+'.cpython-311.pyc'
  const source='import '+name+'\n'+modules[entry]
  const data=await project({...modules,[entry]:source,[cache]:'not a source'})
  const frozen=data.repoProbe.pythonProjects.projects['sums.py']
  assert(!frozen.files.some(f=>f.path.endsWith('.pyc')))
  assert.equal(frozen.dependencies.find(dep=>dep.module===name).bytecodePath,cache)
  const {checkPythonProject,pythonImportGuidance}=await import('../commands/create/paper2plugin/python-project.ts')
  const sources=data.repoProbe.pythonProjects.sources
  assert.throws(()=>checkPythonProject({...frozen,dependencies:[{module:name,scope:'direct',bytecodePath:'../'+cache}]},entry,source,sources),/bytecode/)
  assert.throws(()=>checkPythonProject({...frozen,dependencies:[{module:name,scope:'direct',bytecodePath:'another/'+cache}]},entry,source,sources),/bytecode/)
  assert.match(pythonImportGuidance(frozen,name),/project_settings\.py/)
  const partial={...frozen,files:[{path:'src/ns/tool.py'}]}
  assert.match(pythonImportGuidance(partial,'ns.not_here'),/ns\/tool.py/)
  const nested={...partial,files:[{path:'src/ns/a.py'},{path:'src/ns/b.py'},{path:'src/ns/c/__init__.py'}]}
  assert.match(pythonImportGuidance(nested,'ns.b'),/ns\/b\.py/)
  assert.match(pythonImportGuidance(nested,'ns.c'),/ns\/c\/__init__\.py/)
  assert.equal(pythonImportGuidance({...partial,dependencies:[{module:'ns',declaration:{}}]},'ns.not_here'),undefined)
  assert.match(pythonImportGuidance(frozen,'numbers_demo.missing'),/numbers_demo\/__init__\.py/)
  const declared=await project({...modules,[entry]:source,[cache]:'unused','requirements.txt':'project-settings==1.0'})
  assert.equal(pythonImportGuidance(declared.repoProbe.pythonProjects.projects['sums.py'],name),undefined)
  const {graph,nextActions}=await build(data,2)
  const id=graph.nodes[0].entryId
  assert.ok(nextActions.some(a=>a.action==='review-source'))
  assert.ok(!nextActions.some(a=>['retry-checks','accept-with-repair'].includes(a.action)))
  assert.deepEqual(graph.nodes[0].missingPythonModules,[name])
  assert.match(graph.nodes[0].reason,/project_settings\.py/)
  assert.equal(graph.nodes[0].pythonSourceReview,true)
  const {verifyUserEntry}=await import('../commands/create/user-entry-install-check.ts')
  const old=process.env.DSH_MED_PYTHON_WHEEL_STORE
  process.env.DSH_MED_PYTHON_WHEEL_STORE=join(w,'must-not-be-read')
  try {
    const result=await verifyUserEntry(id,10,{offline:true})
    assert.equal(result.actualRechecks,0)
    assert.equal(result.trust,'candidate')
    assert.equal(result.pythonSourceReview,true)
    assert.match(result.check.reason,/字节码/)
    assert.equal(result.repairHistory,undefined)
  } finally {
    if(old===undefined)delete process.env.DSH_MED_PYTHON_WHEEL_STORE
    else process.env.DSH_MED_PYTHON_WHEEL_STORE=old
  }
})

test('user repair refuses installation-only and source overrides before reading or running the target',async t=>{
  const w=workspace(t)
  const id='cli:user/added/'+'a'.repeat(24)
  for (const args of [
    ['install','repair','run',id,'--install-only'],
    ['install',id,'--repair','--install-only'],
    ['install','repair','run',id,'--source','npm:another@1.0.0'],
    ['install','repair','run',id,'--plan-file',join(w,'not-read.json')],
  ]) {
    const result=spawnSync(process.execPath,[resolve('dist/bin/sagemed-cli.js'),...args],{encoding:'utf8',timeout:20000})
    assert.notEqual(result.status,0)
    assert.match(result.stderr,args.includes('--install-only') ? /--install-only/ : /仅支持 --checks/)
    assert.equal(existsSync(join(w,'inventory','checks')),false)
  }
})

test('startup allows only a declared empty sibling directory, no extra files, links or subdirectories',async t=>{
  workspace(t)
  const folder='src/numbers_demo/tools/runtime_cache'
  const source=['from pathlib import Path','import os','here=Path(__file__).resolve().parent',
    'cache=here / "runtime_cache"','if not os.path.exists(cache):','    os.makedirs(cache)',
    'def add(x,y): return x+y'].join('\n')
  const raw=await project({...modules,[entry]:source})
  const frozen=raw.repoProbe.pythonProjects.projects['sums.py']
  assert.deepEqual(frozen.startupDirectories,[folder])
  const {checkPythonProject}=await import('../commands/create/paper2plugin/python-project.ts')
  for (const startupDirectories of [[folder,folder.toUpperCase()],['../outside'],['outside'],[folder+'/temp'],['src/numbers_demo/tools/__pycache__']]) {
    assert.throws(()=>checkPythonProject({...frozen,startupDirectories},entry,source,raw.repoProbe.pythonProjects.sources),/startup directories/)
  }
  const {graph}=await build(raw)
  assert.equal(graph.nodes[0].runStatus,'formal')
  assert.deepEqual(graph.nodes[0].pythonProject.startupDirectories,[folder])
  const {importRefs}=await import('../commands/create/paper2plugin/python-entries.ts')
  for(const bad of ['"../outside"','"a/b"','"/tmp/file"','get_path()','"__pycache__"']) {
    assert.deepEqual((await importRefs({[entry]:source.replace('"runtime_cache"',bad)})).get(entry).directories,[])
  }
  for(const mutation of ['(cache/"unknown").write_text("extra")','(cache/"folder").mkdir()',
    'cache.rmdir();cache.symlink_to(here, target_is_directory=True)','(here / ("un"+"declared")).mkdir()']) {
    const result=await build(await project({...modules,[entry]:source+'\n'+mutation+'\n'}),2)
    assert.equal(result.graph.nodes[0].runStatus,'candidate')
  }
})

test('a selected Bubblewrap probe sees only the system runtime and a read-only adapter', {
  skip:process.env.DSH_MED_TEST_PAPER_WHEELS!=='1' || process.platform!=='linux' || !existsSync('/usr/bin/bwrap')
},async t=>{
  const {runPythonProbe,pythonProbeEnvironment}=await import('../commands/create/python-grants.ts')
  const root=mkdtempSync(join(tmpdir(),'paper-sandbox-test-'))
  const adapter=join(root,'installed'),outside=join(root,'outside')
  const prior=process.env.DSH_MED_PYTHON_PROBE_SANDBOX
  t.after(()=>{
    if(prior===undefined)delete process.env.DSH_MED_PYTHON_PROBE_SANDBOX
    else process.env.DSH_MED_PYTHON_PROBE_SANDBOX=prior
    rmSync(root,{recursive:true,force:true})
  })
  mkdirSync(adapter)
  writeFileSync(outside,'private')
  const inside=join(adapter,'entry.py')
  writeFileSync(inside,`import sys,os,pathlib,socket
assert not pathlib.Path(sys.argv[1]).exists()
assert os.statvfs(__file__).f_flag & os.ST_RDONLY
assert all(os.environ.get(name) == "1" for name in ("HF_HUB_OFFLINE","TRANSFORMERS_OFFLINE","HF_DATASETS_OFFLINE"))
# The path outside the mount may resolve inside the private tmpfs.
try:
    pathlib.Path(sys.argv[1]).write_text('should not reach the host')
except OSError:
    pass
try:
    pathlib.Path(__file__).with_name('mutation').write_text('should not reach the host')
except OSError:
    pass
else:
    raise AssertionError('unexpected writable adapter')
assert not any(name != "lo" for _,name in socket.if_nameindex())
assert pathlib.Path.cwd() == pathlib.Path("/tmp/work")
print("ok")`)
  for (const name of ['HF_HUB_OFFLINE','TRANSFORMERS_OFFLINE','HF_DATASETS_OFFLINE'])
    assert.equal(pythonProbeEnvironment()[name],undefined)
  process.env.DSH_MED_PYTHON_PROBE_SANDBOX='bwrap'
  const invoke=()=>runPythonProbe(['/usr/bin/python3','-I','-B',inside,outside],adapter,
    {cwd:root,env:pythonProbeEnvironment(),timeoutMs:10000})
  const result=await invoke()
  assert.equal(result.exitCode,0,result.stderr)
  assert.equal(result.stdout.trim(),'ok')
  assert.equal(readFileSync(outside,'utf8'),'private')
  assert.equal(existsSync(join(adapter,'mutation')),false)
  process.env.DSH_MED_PYTHON_PROBE_SANDBOX='invalid'
  await assert.rejects(invoke(),/unexpected Python probe sandbox/)
})

test('Bubblewrap exposes the selected private stdlib but masks other packages, executables and parent files', {
  skip:process.env.DSH_MED_TEST_PAPER_WHEELS!=='1' || process.platform!=='linux' || !existsSync('/usr/bin/bwrap')
},async t=>{
  const {runPythonProbe,pythonProbeEnvironment}=await import('../commands/create/python-grants.ts')
  const {pythonHost}=await import('../commands/create/python-check-base.ts')
  const {copyFileSync,symlinkSync}=await import('node:fs')
  const root=workspace(t),adapter=join(root,'installed'),base=join(root,'private')
  const prior=process.env.DSH_MED_PYTHON_PROBE_SANDBOX
  t.after(()=>{
    if(prior===undefined)delete process.env.DSH_MED_PYTHON_PROBE_SANDBOX
    else process.env.DSH_MED_PYTHON_PROBE_SANDBOX=prior
  })
  mkdirSync(adapter)
  mkdirSync(join(base,'bin'),{recursive:true})
  const interpreter=join(base,'bin','python3')
  copyFileSync('/usr/bin/python3',interpreter)
  const host=await pythonHost([interpreter],adapter)
  const stdlib=join(base,'lib','python'+host.runtime.split('.').slice(0,2).join('.'))
  mkdirSync(join(stdlib,'encodings'),{recursive:true})
  writeFileSync(join(stdlib,'encodings','__init__.py'),'')
  writeFileSync(join(stdlib,'os.py'),'')
  const hidden=[join(base,'config'),join(base,'bin','another'),join(base,'lib','unrelated'),join(base,'lib','libunrelated.so.1')]
  for (const leaf of ['site-packages','dist-packages']) {
    mkdirSync(join(stdlib,leaf))
    hidden.push(join(stdlib,leaf,'unreviewed.py'))
  }
  for(const path of hidden)writeFileSync(path,'private')
  const program='import sys, pathlib; p=pathlib.Path(sys.argv[1]); assert (p / "os.py").is_file(); assert all(not pathlib.Path(x).exists() for x in sys.argv[2:])'
  process.env.DSH_MED_PYTHON_PROBE_SANDBOX='bwrap'
  const invoke=()=>runPythonProbe(['/usr/bin/python3','-IB','-c',program,stdlib,...hidden],adapter,
    {cwd:root,env:pythonProbeEnvironment(),timeoutMs:10000},host)
  const result=await invoke()
  assert.equal(result.exitCode,0,result.stderr)
  if (existsSync('/usr/bin/readelf')) {
    // A local ELF fixture, inspected only. No need for compilers, packages,
    // a particular optional stdlib module or the host's library layout.
    const dyn=join(stdlib,'lib-dynload')
    mkdirSync(dyn)
    copyFileSync(interpreter,join(dyn,'fixture.so'))
    const header=spawnSync('/usr/bin/readelf',['-Wd','--',interpreter],{encoding:'utf8',env:{LC_ALL:'C'}})
    const dependency=header.stdout.match(/\(NEEDED\)\s+Shared library: \[(lib(?:c|m)\.so\.\d+)\]/)?.[1]
    if (dependency) {
      const sibling=join(base,'lib',dependency)
      copyFileSync(interpreter,sibling)
      const {copyExtensionLibraries}=await import('../commands/create/python-grants.ts')
      const venv=join(root,'copy')
      mkdirSync(join(venv,'lib'),{recursive:true})
      await copyExtensionLibraries(host,venv)
      assert.deepEqual(readFileSync(join(venv,'lib',dependency)),readFileSync(sibling))
      assert(!existsSync(join(venv,'lib','libunrelated.so.1')))
      await assert.rejects(copyExtensionLibraries(host,venv),/EEXIST/)
      const check=await runPythonProbe(['/usr/bin/python3','-IB','-c',
        'import sys,pathlib; assert pathlib.Path(sys.argv[1]).is_file(); assert not any(pathlib.Path(p).exists() for p in sys.argv[2:])',
        sibling,...hidden],adapter,{cwd:root,env:pythonProbeEnvironment(),timeoutMs:10000},host)
      assert.equal(check.exitCode,0,check.stderr)
      rmSync(sibling)
      symlinkSync(hidden[0],sibling)
      hidden.push(sibling)
      const hiddenAlias=await invoke()
      assert.equal(hiddenAlias.exitCode,0,hiddenAlias.stderr)
    }
    rmSync(dyn,{recursive:true})
    symlinkSync(base,dyn)
    await assert.rejects(invoke(),/unexpected CPython extension directory/)
    const {unlinkSync}=await import('node:fs')
    unlinkSync(dyn)
  }
  rmSync(join(stdlib,'site-packages'),{recursive:true})
  symlinkSync(base,join(stdlib,'site-packages'))
  await assert.rejects(invoke(),/unexpected CPython package directory/)
})

test('explicit pinned Python refresh covers imports deferred by a matching resource precondition',async t=>{
  workspace(t)
  const {revisePythonSource}=await import('../commands/create/paper2plugin/python-revision.ts')
  const {probeCommands}=await import('../commands/create/paper2plugin/python-entries.ts')
  const driver='engine/driver.py'
  const limited={
    'engine/__init__.py':'from .driver import add\n',
    [driver]:'from arithmetic.ops import combine\n\ndef add(x:int,y:int=2)->int:\n    return combine(x,y)\n'
  }
  const complete={...limited,
    'engine/arithmetic/__init__.py':'from .ops import combine\n',
    'engine/arithmetic/ops.py':'def combine(x:int,y:int=2)->int:\n    return x+y\n'
  }
  const old=await project(limited,{entry:driver}),current=await project(complete,{entry:driver})
  const before=old.repoProbe,after=current.repoProbe,path='driver.py'
  const prior=before.pythonProjects.projects[path]
  assert.deepEqual(prior.missing,[])
  assert.ok(prior.dependencies.some(d=>d.scope==='direct' && d.module==='arithmetic'))
  const target='driver',entryId='cli:user/added/'+'b'.repeat(24),entryVersion='a'.repeat(64)
  const command=probeCommands(before).find(c=>c.python?.path===path && c.python.name==='add')
  const item={id:target,type:'cli',decision:'generate',binRef:'cli-bin',requires:[]}
  const receipt={routingPlan:{items:[item],bins:[{command,ref:item.binRef,probeIndex:0}]},
    outcomes:[{id:target,outcome:'generated',entryId}]}
  const input={...parsePaperInput({materials:[old],targetType:'auto'}),reviseTarget:target,offline:false}
  const check={entryId,check:{entryVersion,status:'configure'},missingResources:['SERVICE_KEY']}
  const parent={localInventory:{targets:[{id:target,entryId,entryVersion,available:false,missingResources:['SERVICE_KEY']}],installationChecks:[check]}}
  let scans=0
  const scan=async(owner,repo,get,pin)=>{
    scans++
    assert.equal(root,'https://github.com/'+owner+'/'+repo)
    assert.deepEqual(pin,{revision:sha,subdirectory:before.subdirectory,pythonPath:path})
    return after
  }
  const redo=(data,source,review='refresh',probe=scan)=>revisePythonSource(data,source,receipt,['check original source'],probe,review)
  for(const change of [
    (p,d)=>{d.offline=true},p=>{p.localInventory.targets[0].available=true},
    p=>{p.localInventory.installationChecks[0].check.entryVersion='f'.repeat(64)},
    p=>{p.localInventory.installationChecks[0].missingResources=[]},
    p=>{p.localInventory.targets[0].missingResources=['OTHER_KEY']}
  ]){
    const data=structuredClone(input),source=structuredClone(parent)
    change(source,data)
    assert.equal(await redo(data,source),undefined)
  }
  assert.equal(await redo(structuredClone(input),parent,()=>assert.fail('automatic revision')),undefined)
  assert.equal(scans,0)
  assert.equal(await redo(structuredClone(input),parent,'refresh',async()=>before),undefined)
  assert.equal(await redo(structuredClone(input),parent,'refresh',async()=>({...after,revision:'b'.repeat(40)})),undefined)
  const data=structuredClone(input),plan=await redo(data,parent)
  assert.equal(scans,1)
  assert.deepEqual(plan.items,[item])
  assert.deepEqual(plan.bins[0].command.python,command.python)
  assert.notEqual(plan.bins[0].command.pythonProject.digest,command.pythonProject.digest)
  const captured=data.materials[0].repoProbe.pythonProjects.projects[path]
  assert.equal(captured.srcRoot,'engine')
  assert.deepEqual(captured.files.map(f=>f.path),Object.keys(complete).sort())
  assert.deepEqual(check.missingResources,['SERVICE_KEY'])
})

test('a pinned refresh includes only required unavailable modules already in the reviewed package',async t=>{
  workspace(t)
  const {revisePythonSource}=await import('../commands/create/paper2plugin/python-revision.ts')
  const {probeCommands}=await import('../commands/create/paper2plugin/python-entries.ts')
  const files={
    'engine/__init__.py':'from .driver import run\n',
    'engine/driver.py':'from .worker import work\nfrom arithmetic.ops import combine\n\ndef run(x:int)->int:\n    return work(combine(x,x))\n',
    'engine/worker.py':'from arithmetic.ops import combine\n\ndef work(x:int)->int:\n    return combine(x,x)\n'
  }
  const current={...files,'engine/arithmetic/__init__.py':'from .ops import combine\n',
    'engine/arithmetic/ops.py':'def combine(x:int,y:int)->int:\n    return x+y\n'}
  const capture=(source,id)=>project(source,{entry:'engine/'+id+'.py'})
  const ids=['driver','worker']
  const [caller,worker]=await Promise.all(ids.map(id=>capture(files,id)))
  const fresh=await Promise.all(ids.map(id=>capture(current,id)))
  const probe=caller.repoProbe,supplement=worker.repoProbe
  probe.pythonEntries.push(...supplement.pythonEntries)
  Object.assign(probe.samples,supplement.samples)
  Object.assign(probe.reads,supplement.reads)
  for (const key of ['projects','sources']) Object.assign(probe.pythonProjects[key],supplement.pythonProjects[key])
  const commands=probeCommands(probe)
  const bins=ids.map(ref=>({ref,probeIndex:0,command:commands.find(c=>c.python?.path===ref+'.py')}))
  const items=ids.map(id=>({id,type:'cli',decision:'generate',binRef:id,requires:id==='driver'?['worker']:[]}))
  const targets=ids.map((id,i)=>({id,available:false,entryId:'cli:user/added/'+String(i).repeat(24),
    entryVersion:String(i).repeat(64),missingResources:['SERVICE_KEY']}))
  const installationChecks=targets.map(({entryId,entryVersion,missingResources})=>({entryId,missingResources,check:{status:'configure',entryVersion}}))
  const parent={localInventory:{targets,installationChecks}}
  const receipt={routingPlan:{items,bins},outcomes:targets.map(({id,entryId})=>({id,entryId,outcome:'generated'}))}
  const input={materials:[caller],reviseTarget:'driver',targetType:'auto'}
  const scans=[]
  const scan=async(owner,repo,get,pin)=>{
    assert.equal(pin.revision,sha)
    scans.push(pin.pythonPath)
    return fresh[ids.indexOf(pin.pythonPath.slice(0,-3))].repoProbe
  }
  const redo=()=>revisePythonSource(structuredClone(input),parent,receipt,['review imports'],scan,'refresh')
  const plan=await redo()
  assert.deepEqual(scans.splice(0),['driver.py','worker.py'])
  assert.deepEqual(plan.items,items)
  for (const [i,bin] of plan.bins.entries()) {
    assert.deepEqual(bin.command.python,bins[i].command.python)
    assert.notEqual(bin.command.pythonProject.digest,bins[i].command.pythonProject.digest)
  }
  targets[1].available=true
  assert.deepEqual((await redo()).bins[1],bins[1])
  assert.deepEqual(scans.splice(0),['driver.py'])
  targets[1].available=false
  items[0].requires=[]
  assert.deepEqual((await redo()).bins[1],bins[1])
  assert.deepEqual(scans,['driver.py'])
})

test('a packaged driver pins an absolute sibling package without discarding the initializer',async t=>{
  workspace(t)
  const driver='engine/driver.py',child='engine/arithmetic/ops.py'
  const files={
    'engine/__init__.py':'from .driver import add\n',
    [driver]:'from arithmetic.ops import combine\n\ndef add(x:int,y:int=2)->int:\n    return combine(x,y)\n',
    'engine/arithmetic/__init__.py':'from .ops import combine\n',
    [child]:'def combine(x:int,y:int=2)->int:\n    return x+y\n',
    'engine/arithmetic/debug.py':'raise RuntimeError("unused")'
  }
  for(const path of [driver,child]){
    const code=await project(files,{entry:path})
    const snap=Object.values(code.repoProbe.pythonProjects.projects).find(p=>p.entry===path)
    assert.ok(snap)
    assert.equal(snap.root,'')
    assert.equal(snap.srcRoot,'engine')
    assert.deepEqual(snap.files.map(f=>f.path),Object.keys(files).filter(p=>!p.endsWith('debug.py')).sort())
    assert.deepEqual(snap.missing,[])
    assert.equal(snap.dependencies?.some(d=>d.module==='arithmetic')??false,false)
    const view=await build(code)
    assert.equal(view.graph.nodes[0].runStatus,'formal')
    const invalid=structuredClone(view.graph)
    invalid.nodes[0].pythonProject.srcRoot='arithmetic'
    assert.throws(()=>validGraph(invalid))
  }
})

test('a second package root needs a direct local import with no link, distribution or namespace collision',async t=>{
  workspace(t)
  const entry='bundle/main.py',leaf='bundle/methods/local.py'
  const files={
    'bundle/__init__.py':'from .main import add\n',
    [entry]:'from methods.local import combine\n\ndef add(x:int,y:int=2)->int:\n    return combine(x,y)\n',
    'bundle/methods/__init__.py':'',
    [leaf]:'def combine(x,y): return x+y\n'
  }
  for(const [replace,link] of [
    [{'requirements.txt':'methods==1.0.0'}],
    [{'methods/__init__.py':'','methods/local.py':files[leaf]}],
    [{'methods.py':''}],
    [{'bundle/methods.py':''}],
    [{[entry]:'def add(x:int,y:int=2)->int:\n    from methods.local import combine\n    return combine(x,y)\n'}],
    [{},leaf]
  ]){
    const code=await project({...files,...replace},{entry,link})
    const snap=Object.values(code.repoProbe.pythonProjects.projects).find(p=>p.entry===entry)
    assert.ok(snap)
    assert.equal(snap.srcRoot,undefined)
  }
  const partial=await project(files,{entry,unavailable:leaf})
  const incomplete=Object.values(partial.repoProbe.pythonProjects.projects).find(p=>p.entry===entry)
  assert.equal(incomplete.srcRoot,undefined)
  assert(incomplete.missing.includes(leaf))
})

test('a root-level command package keeps its initializer and resolves a separate src package',async t=>{
  workspace(t)
  const script='commands/entry.py'
  const files={
    [script]:'from local_numbers.maths import combine\n\ndef add(x:int,y:int=2)->int:\n    return combine(x,y)\n',
    'commands/__init__.py':'',
    'pyproject.toml':'[tool.setuptools.packages.find]\nwhere = ["src"]',
    'src/local_numbers/__init__.py':'',
    'src/local_numbers/maths.py':'def combine(x,y): return x+y',
    'src/local_numbers/unused.py':'raise RuntimeError("not required")'
  }
  const code=await project(files,{entry:script})
  const snap=Object.values(code.repoProbe.pythonProjects.projects)[0]
  assert.equal(snap.root,'')
  assert.equal(snap.srcRoot,'src')
  assert.deepEqual(snap.files.map(f=>f.path),['commands/__init__.py',script,
    'src/local_numbers/__init__.py','src/local_numbers/maths.py'])
  assert.deepEqual(snap.missing,[])
  const view=await build(code)
  assert.equal(view.graph.nodes[0].runStatus,'formal')
  for(const variant of [
    Object.fromEntries(Object.entries(files).filter(([p])=>p!=='pyproject.toml')),
    {...files,'src/__init__.py':''},
    {...files,'local_numbers/__init__.py':'','local_numbers/maths.py':files['src/local_numbers/maths.py']}
  ]){
    const other=await project(variant,{entry:script})
    assert.equal(Object.values(other.repoProbe.pythonProjects.projects)[0].srcRoot,undefined)
  }
})

test('a nested command resolves a unique sibling src package and the nearest declaration from the pinned tree',async t=>{
  workspace(t)
  const script='suite/scripts/entry.py'
  const files={
    [script]:'from local_numbers import combine\n\ndef add(x:int,y:int=2)->int:\n    return combine(x,y)\n',
    'suite/setup.py':'raise RuntimeError("never execute this")',
    'suite/src/local_numbers/__init__.py':'from .maths import combine',
    'suite/src/local_numbers/maths.py':'def combine(x,y): return x+y',
    'suite/src/local_numbers/extra.py':'raise RuntimeError("not required")',
    'suite/requirements.txt':'example_dep>=5',
    'other/requirements.txt':'example_dep==7',
    'requirements.txt':'example_dep==4'
  }
  const code=await project(files,{entry:script})
  const snap=Object.values(code.repoProbe.pythonProjects.projects)[0]
  assert.equal(snap.srcRoot,'suite/src')
  assert.deepEqual(snap.files.map(f=>f.path),[script,'suite/src/local_numbers/__init__.py','suite/src/local_numbers/maths.py'])
  assert(!snap.dependencies?.some(d=>d.module==='local_numbers'))
  const {graph}=await build(code)
  assertPaperGraph(graph)
  const invalid=structuredClone(graph)
  invalid.nodes[0].pythonProject.srcRoot='other/src'
  assert.throws(()=>assertPaperGraph(invalid),/import root/)
  const bad=structuredClone(code)
  Object.values(bad.repoProbe.pythonProjects.projects)[0].srcRoot='../src'
  assert.throws(()=>parsePaperInput({materials:[bad],targetType:'auto'}),/src import root/)
  const withImport={...files,[script]:'import example_dep\n'+files[script]}
  const evidence=await project(withImport,{entry:script})
  const dep=Object.values(evidence.repoProbe.pythonProjects.projects)[0].dependencies.find(d=>d.module==='example_dep')
  assert.equal(dep.declaration.file,'suite/requirements.txt')
  assert.equal(dep.declaration.requirement,'example_dep>=5')
  for (const variant of [
    Object.fromEntries(Object.entries(files).filter(([name])=>name!=='suite/setup.py')),
    {...files,'pyproject.toml':'','src/local_numbers/__init__.py':'raise RuntimeError()'},
    {...files,'suite/scripts/local_numbers.py':'def combine(x,y): return x+y'}
  ]) {
    const other=await project(variant,{entry:script})
    assert(!Object.values(other.repoProbe.pythonProjects.projects)[0].srcRoot)
  }
})

test('runtime version conflicts name only present pinned releases, never arbitrary traceback data',async()=>{
  const {importVersionConflict}=await import('../commands/create/python-wheels.ts')
  const files=['source_reader-3.2.0-py3-none-any.whl','base_array-1.7-py3-none-any.whl']
  const err='ImportError: Source_Reader requires Base_Array 2.0 or newer, found 1.7'
  const conflict={owner:'source-reader==3.2.0',required:'base-array>=2.0',installed:'base-array==1.7',observedAt:'import'}
  assert.deepEqual(importVersionConflict('private text\n'+err+'\n',files),conflict)
  assert.deepEqual(importVersionConflict('RuntimeError: source-reader requires base-array>=2.0, but found 1.7',files),conflict)
  for (const line of [err+' /path',err.replace('found 1.7','found 1.8'),err+'\nValueError: different',err.replace('Base_Array','unknown')]) {
    assert.equal(importVersionConflict(line,files),undefined)
  }
  assert.equal(importVersionConflict(err,files.slice(1)),undefined)
})

test('DSH can recover when a reviewed wheel enforces a dependency version only during import',
  {skip:process.env.DSH_MED_TEST_PAPER_WHEELS!=='1'},async t=>{
  const {store,bundle}=await reviewedStore(t,true)
  const initial=['paper_reader','3.0.0','raise ImportError("paper-reader requires paper-array 2.0 or newer, found 1.0.0")\n']
  const dep=['paper_array','1.0.0','value=3\n']
  const rejected=bundle('small',[initial,dep])
  bundle('irrelevant',[initial,dep,['unrelated','1.0.0','']])
  const accepted=bundle('other',[['paper_reader','2.0.0','from paper_array import value\n'],dep,['more','1.0.0',''],['other','1.0.0','']])
  const source=await project({...modules,[entry]:'import paper_reader\n'+modules[entry]})
  const first=await build(source,2)
  process.env.DSH_MED_PYTHON_WHEEL_STORE=store
  const id=first.graph.nodes[0].entryId
  const row=cli(['install','repair','run',id,'--max-rounds','2','--json']).checks[0]
  assert.deepEqual(row.repairHistory.map(a=>a.to),[rejected,accepted])
  assert.equal(row.repairHistory[1].issue.kind,'import-version')
  assert.match(row.failures[1],/paper-reader==3.0.0.*paper-array>=2.0/)
  assert.equal(row.actualRechecks,2)
  assert.equal(row.trust,'formal')
})

test('versioned Python cache grants expose only hash-checked snapshots, never their source directory', async t=>{
  const {parsePythonGrants,pythonGrant,pythonProbeEnvironment,runPythonProbe}=await import('../commands/create/python-grants.ts')
  const {createHash}=await import('node:crypto')
  const {symlinkSync,unlinkSync}=await import('node:fs')
  const dir=workspace(t), root=join(dir,'private-cache'),adapter=join(dir,'adapter')
  mkdirSync(root)
  mkdirSync(adapter)
  const ref='DEMO_CACHE_DIR',config='DSH_MED_PYTHON_GRANTS',mode='DSH_MED_PYTHON_PROBE_SANDBOX'
  const old=[ref,config,mode].map(k=>[k,process.env[k]])
  t.after(()=>{for(const [k,v] of old) if(v===undefined)delete process.env[k];else process.env[k]=v})
  const file=join(dir,'grant.json'),name='a'.repeat(40),data='sample dictionary\n'
  const sha256=createHash('sha256').update(data).digest('hex')
  const spec={entryId:'cli:user/added/'+'f'.repeat(24),version:'3'.repeat(64),envRefs:[ref],cacheFiles:[{ref,name,sha256}]}
  const wire=value=>({schemaVersion:1,entries:[value]})
  const valid=new Ajv2020({strict:false}).compile(read('docs/schemas/paper-python-grants.schema.json'))
  assert(valid(wire(spec)))
  for (const x of [{ref:'BASH_CACHE_DIR'}, {name:'../etc/passwd'}, {name:'startup.py'}, {name:'/' + name},
    {sha256:'bad'}, {ref:'UNKNOWN_CACHE_DIR'}, {ref:'DEMO_API_KEY'}, {url:'https://example.org'}]) {
    assert.throws(()=>parsePythonGrants(wire({...spec,cacheFiles:[{ref,name,sha256,...x}]})))
  }
  assert.throws(()=>parsePythonGrants(wire({...spec,cacheFiles:[...spec.cacheFiles,{ref,name,sha256:'1'.repeat(64)}]})))
  process.env[config]=file
  process.env[ref]=root
  writeFileSync(join(root,'unrelated'),'private')
  writeFileSync(join(root,name),data)
  writeFileSync(file,JSON.stringify(wire(spec)))
  const row={id:spec.entryId,version:spec.version,raw:{}}
  const grant=await pythonGrant(row)
  assert(Object.isFrozen(grant.cacheFiles[0]))
  const env=pythonProbeEnvironment(grant)
  assert.equal(env[ref],undefined)
  const code=['import os,pathlib,sys','p=pathlib.Path(os.environ["DEMO_CACHE_DIR"])',
    'assert not (p / "unrelated").exists()','assert len(list(p.iterdir())) == 1',
    'assert (p / "'+name+'").read_text() == "sample dictionary\\n"',
    'if sys.argv[1]=="bwrap": assert os.statvfs(p).f_flag & os.ST_RDONLY',
    'print(str(p))'].join('\n')
  const probe=g=>runPythonProbe(['/usr/bin/python3','-I','-B','-c',code,process.env[mode]],adapter,
    {cwd:dir,env,timeoutMs:12000},undefined,g)
  process.env[mode]='off'
  await assert.rejects(probe({...grant}),/unverified/)
  if (existsSync('/usr/bin/python3')) for (const choice of ['off',...(process.platform==='linux'&&existsSync('/usr/bin/bwrap')?['bwrap']:[])]) {
    process.env[mode]=choice
    const r=await probe(grant)
    assert.equal(r.exitCode,0,r.stderr)
    assert.notEqual(r.stdout.trim(),root)
    if(choice==='bwrap') assert.equal(r.stdout.trim(),'/tmp/approved/'+ref)
    else assert(!existsSync(r.stdout.trim()))
  }
  writeFileSync(join(root,name),'changed')
  await assert.rejects(probe(grant),/invalid approved Python cache/)
  if (process.platform!=='win32') {
    unlinkSync(join(root,name))
    writeFileSync(join(root,'unrelated'),data)
    symlinkSync(join(root,'unrelated'),join(root,name))
    await assert.rejects(probe(grant),/invalid approved Python cache/)
  }
})

test('pinned model files preserve relative paths, immutable source and exact bytes in sandbox and installation receipts',async t=>{
  const {parsePythonGrants,pythonGrant,pythonProbeEnvironment,runPythonProbe}=await import('../commands/create/python-grants.ts')
  const {createHash}=await import('node:crypto')
  const dir=workspace(t),root=join(dir,'private-model'),adapter=join(dir,'adapter')
  const ref='EXAMPLE_MODEL_CACHE',config='DSH_MED_PYTHON_GRANTS',mode='DSH_MED_PYTHON_PROBE_SANDBOX'
  const old=[ref,config,mode].map(k=>[k,process.env[k]])
  t.after(()=>{for(const [key,value] of old)if(value===undefined)delete process.env[key];else process.env[key]=value})
  const revision='c'.repeat(40),name='models--example--encoder/snapshots/'+revision+'/config.json'
  const data='{"model_type":"fixture"}',sha256=createHash('sha256').update(data).digest('hex')
  const file={ref,name,sha256,bytes:Buffer.byteLength(data),type:'model',
    source:{url:'https://example.org/encoder/resolve/'+revision+'/config.json',revision}}
  const wire=value=>({schemaVersion:1,entries:[{entryId:'cli:user/added/'+'d'.repeat(24),version:'e'.repeat(64),
    envRefs:[ref],cacheFiles:value}]})
  const schema=new Ajv2020({strict:false}).compile(read('docs/schemas/paper-python-grants.schema.json'))
  assert(schema(wire([file])))
  for(const change of [{name:'a/../outside'}, {name:'/outside'}, {bytes:0},
    {source:{...file.source,url:'https://example.org/encoder/resolve/main/config.json'}},
    {source:{...file.source,url:file.source.url+'?token=secret'}}, {bytes:undefined}]){
    assert.throws(()=>parsePythonGrants(wire([{...file,...change}])))
  }
  assert.throws(()=>parsePythonGrants(wire([file,{...file,name:name+'/another'}])))
  assert.throws(()=>parsePythonGrants(wire([file,{...file,name:'other',type:'dataset'}])))
  mkdirSync(join(root,'models--example--encoder','snapshots',revision),{recursive:true})
  mkdirSync(adapter)
  writeFileSync(join(root,name),data)
  writeFileSync(join(root,'private'),'not in the grant')
  process.env[config]=join(dir,'model-grant.json')
  process.env[ref]=root
  writeFileSync(process.env[config],JSON.stringify(wire([file])))
  const row={id:'cli:user/added/'+'d'.repeat(24),version:'e'.repeat(64),raw:{}}
  const grant=await pythonGrant(row)
  assert.deepEqual(grant.cacheFiles,[file])
  const env=pythonProbeEnvironment(grant)
  assert.equal(env[ref],undefined)
  const code=['import os,pathlib','root=pathlib.Path(os.environ["'+ref+'"])',
    'assert not (root / "private").exists()',
    'assert (root / "'+name+'").read_text() == '+JSON.stringify(data),
    'assert len(list(root.rglob("config.json")))==1',
    'if os.environ.get("PROBE_READ_ONLY")=="1": assert os.statvfs(root).f_flag & os.ST_RDONLY'].join('\n')
  if(existsSync('/usr/bin/python3'))for(const sandbox of ['off',...(process.platform==='linux'&&existsSync('/usr/bin/bwrap')?['bwrap']:[])]){
    process.env[mode]=sandbox
    const result=await runPythonProbe(['/usr/bin/python3','-I','-B','-c',code],adapter,
      {cwd:dir,env:{...env,PROBE_READ_ONLY:sandbox==='bwrap'?'1':'0'},timeoutMs:12000},undefined,grant)
    assert.equal(result.exitCode,0,result.stderr)
  }
  if(process.platform!=='win32'){
    const {linkSync,unlinkSync}=await import('node:fs')
    const link=join(root,'linked-config')
    linkSync(join(root,name),link)
    await assert.rejects(runPythonProbe(['/usr/bin/python3','-I','-B','-c',code],adapter,
      {cwd:dir,env,timeoutMs:12000},undefined,grant),/expected an independent nonempty regular file/)
    unlinkSync(link)
  }
  writeFileSync(join(root,name),'{"model_type":"changed"}')
  await assert.rejects(runPythonProbe(['/usr/bin/python3','-I','-B','-c',code],adapter,
    {cwd:dir,env,timeoutMs:12000},undefined,grant),/SHA-256 mismatch/)
  writeFileSync(join(root,name),'{"model_type":"longer-content"}')
  await assert.rejects(runPythonProbe(['/usr/bin/python3','-I','-B','-c',code],adapter,
    {cwd:dir,env,timeoutMs:12000},undefined,grant),/recorded file size mismatch/)
})

test('Python startup and case receipts bind local cache digests without serializing host paths',async t=>{
  const {createHash}=await import('node:crypto')
  const dir=workspace(t),root=join(dir,'original-cache'),ref='DEMO_CACHE_DIR',config='DSH_MED_PYTHON_GRANTS'
  const old=[ref,config].map(k=>[k,process.env[k]])
  t.after(()=>{for(const [k,v] of old) if(v===undefined)delete process.env[k];else process.env[k]=v})
  delete process.env[ref]
  delete process.env[config]
  const name='d'.repeat(40),code=['import os','from pathlib import Path',
    'cache=Path(os.environ["DEMO_CACHE_DIR"])','assert len(list(cache.iterdir()))==1',
    'assert (cache / "'+name+'").read_text()=="approved"',py].join('\n')
  const initial=await build(code,2)
  const {entryId,version}=initial.graph.nodes[0]
  const sha256=createHash('sha256').update('approved').digest('hex')
  const cacheFiles=[{ref,name,sha256}]
  process.env[config]=join(dir,'grants.json')
  writeFileSync(process.env[config],JSON.stringify({schemaVersion:1,entries:[{entryId,version,envRefs:[ref],cacheFiles}]}))
  const verify=['install','verify',entryId,'--json']
  assert.deepEqual(cli(verify,2).checks[0].missingResources,[ref])
  mkdirSync(root)
  writeFileSync(join(root,name),'approved')
  writeFileSync(join(root,'unrelated'),'private')
  process.env[ref]=root
  const cases=join(dir,'cases.json')
  writeFileSync(cases,JSON.stringify({schemaVersion:1,cases:[{input:{x:3},expected:5}]}))
  const passed=cli([...verify,'--checks',cases]).checks[0]
  assert.equal(passed.pythonCheck.passed,true)
  assert.deepEqual(passed.pythonCacheFiles,cacheFiles)
  const result=cli(['create','build','--draft',initial.graph.draftId,'--resume'])
  const install=read(result.installation.file)
  assertPaperInstall(install)
  const record=install.entries[0].config
  assert.deepEqual(record.pythonGrantedRefs,[ref])
  assert.deepEqual(record.pythonCacheFiles,cacheFiles)
  assert(!JSON.stringify(install).includes(root))
  record.pythonCacheFiles[0].ref='UNKNOWN_CACHE_DIR'
  const {digest,...body}=install
  assert.throws(()=>assertPaperInstall({...body,digest:snapshotDigest(body)}),/matching Python grant/)
  writeFileSync(join(root,name),'changed')
  const failed=cli(verify,2).checks[0]
  assert.equal(failed.trust,'candidate')
  assert(!JSON.stringify(failed).includes(root))
})

test('Python installation records preserve pinned model source and file type',async t=>{
  const {createHash}=await import('node:crypto')
  const dir=workspace(t),root=join(dir,'original-cache'),ref='DEMO_MODEL_CACHE',config='DSH_MED_PYTHON_GRANTS'
  const old=[ref,config].map(k=>[k,process.env[k]])
  t.after(()=>{for(const [k,v] of old) if(v===undefined)delete process.env[k];else process.env[k]=v})
  delete process.env[ref]
  delete process.env[config]
  const name='model/snapshots/'+'a'.repeat(40)+'/config.json',code=['import os','from pathlib import Path',
    'cache=Path(os.environ["DEMO_MODEL_CACHE"])','assert len(list(cache.iterdir()))==1',
    'assert (cache / "'+name+'").read_text()=="approved"',py].join('\n')
  const initial=await build(code,2)
  const {entryId,version}=initial.graph.nodes[0]
  const sha256=createHash('sha256').update('approved').digest('hex')
  const revision='a'.repeat(40)
  const cacheFiles=[{ref,name,sha256,bytes:8,type:'model',source:{url:'https://example.org/model/resolve/'+revision+'/config.json',revision}}]
  process.env[config]=join(dir,'grants.json')
  writeFileSync(process.env[config],JSON.stringify({schemaVersion:1,entries:[{entryId,version,envRefs:[ref],cacheFiles}]}))
  const verify=['install','verify',entryId,'--json']
  assert.deepEqual(cli(verify,2).checks[0].missingResources,[ref])
  mkdirSync(join(root,'model','snapshots',revision),{recursive:true})
  writeFileSync(join(root,name),'approved')
  writeFileSync(join(root,'unrelated'),'private')
  process.env[ref]=root
  const cases=join(dir,'cases.json')
  writeFileSync(cases,JSON.stringify({schemaVersion:1,cases:[{input:{x:3},expected:5}]}))
  const passed=cli([...verify,'--checks',cases]).checks[0]
  assert.equal(passed.pythonCheck.passed,true)
  assert.deepEqual(passed.pythonCacheFiles,cacheFiles)
  const result=cli(['create','build','--draft',initial.graph.draftId,'--resume'])
  const install=read(result.installation.file)
  assertPaperInstall(install)
  const record=install.entries[0].config
  assert.deepEqual(record.pythonGrantedRefs,[ref])
  assert.deepEqual(record.pythonCacheFiles,cacheFiles)
  assert(!JSON.stringify(install).includes(root))
  record.pythonCacheFiles[0].ref='UNKNOWN_CACHE_DIR'
  const {digest,...body}=install
  assert.throws(()=>assertPaperInstall({...body,digest:snapshotDigest(body)}),/matching Python grant/)
  writeFileSync(join(root,name),'changed')
  const failed=cli(verify,2).checks[0]
  assert.equal(failed.trust,'candidate')
  assert(!JSON.stringify(failed).includes(root))
})

test('offline startup reports connection failures without returning the URL or granting access', {
  skip:process.platform!=='linux' || !existsSync('/usr/bin/bwrap') || !existsSync('/usr/bin/python3')
},async t=>{
  workspace(t)
  const vars=['DSH_MED_PYTHON_PROBE_SANDBOX','DSH_MED_PYTHON'].map(k=>[k,process.env[k]])
  t.after(()=>{for(const [k,v] of vars) if(v===undefined)delete process.env[k];else process.env[k]=v})
  process.env.DSH_MED_PYTHON_PROBE_SANDBOX='bwrap'
  process.env.DSH_MED_PYTHON='/usr/bin/python3'
  const {graph}=await build('raise ConnectionError("https://private.invalid/nonpublic")\n'+py,2)
  const node=graph.nodes[0]
  assert.equal(node.runStatus,'candidate')
  assert.match(node.reason,/ConnectionError, src\/math_helpers\.py#L1.*cacheFiles/)
  assert(!node.reason.includes('private.invalid'))
  assert.deepEqual(node.missingResources,[])
})

test('a conditional Python import stays conditional through a cycle until an eager path reaches it',async()=>{
  const {freezePythonProjects}=await import('../commands/create/paper2plugin/python-project.ts')
  const code={
    'pkg/main.py':'if enabled:\n    from .extra import load\nfrom .base import compute\n',
    'pkg/__init__.py':'import bootstrap_dep\n',
    'pkg/base.py':'import required_dep\nfrom . import shared\n',
    'pkg/shared.py':'import another_dep\n',
    'pkg/extra/__init__.py':'import optional_init_dep\nfrom . import helper\n',
    'pkg/extra/helper.py':'from . import cycle\nimport optional_dep\nfrom .. import shared\n',
    'pkg/extra/cycle.py':'from . import helper\nimport recursive_dep\n',
  }
  const tree={truncated:false,tree:Object.keys(code).map(path=>({path,mode:'100644',type:'blob'}))}
  async function run(suffix){
    const result=await freezePythonProjects(tree,'',[{path:'pkg/main.py'}],
      {'pkg/main.py':code['pkg/main.py']+suffix},async file=>code[file])
    const project=result.projects['pkg/main.py']
    assert.deepEqual(project.missing,[])
    assert.deepEqual(project.files.map(t=>t.path).sort(),Object.keys(code).sort())
    return Object.fromEntries(project.dependencies.map(d=>[d.module,d.scope]))
  }
  const optional=await run('')
  assert.deepEqual(optional,{bootstrap_dep:'direct',required_dep:'direct',another_dep:'direct',
    optional_init_dep:'conditional',optional_dep:'conditional',recursive_dep:'conditional'})
  const shared=await run('from .extra import helper\n')
  assert.deepEqual(shared,Object.fromEntries(Object.keys(optional).map(k=>[k,'direct'])))
})

test('only static package version reads import bounded plain text from regular pinned blobs',async()=>{
  const {freezePythonProjects,versionFilePath}=await import('../commands/create/paper2plugin/python-project.ts')
  const {importRefs}=await import('../commands/create/paper2plugin/python-entries.ts')
  const path='pkg/meta/version',main='pkg/__init__.py'
  const src='import os\nfolder=os.path.dirname(os.path.join(os.path.abspath(__file__)))\n'+
    'with open(os.path.join(folder, "meta/version"), "r", encoding="utf-8") as fd:\n    __version__=fd.read().strip()\n'
  const scan=async content=>(await importRefs({[main]:content})).get(main)?.versions??[]
  assert.deepEqual(await scan(src),[path])
  assert.deepEqual(await scan('from pathlib import Path\nVERSION=(Path(__file__).parent/"VERSION.txt").read_text().strip()'),['pkg/VERSION.txt'])
  for(const value of [src.replace('meta/version','../version'),src.replace('meta/version','meta/config'),
    src.replace('__version__','input_text'),src.replace('fd.read','other.read'),src.replace('"r"','"w"'),
    src.replace('"meta/version"','user_path'),src.replace('import os','import os\nos=None'),
    'def read():\n    VERSION=open("version").read()'])assert.deepEqual(await scan(value),[])
  for(const value of ['cache/private/VERSION','../VERSION','secrets/version.txt','data/patient/version','x/Version.ini'])
    assert.equal(versionFilePath(value),false)
  async function check(data,{mode='100644',truncated=false,size=Buffer.byteLength(data)}={}){
    const reads=[]
    const v=await freezePythonProjects({truncated,tree:[
      {type:'blob',path:main,mode:'100644'},{type:'blob',path,mode,size},
      {type:'blob',path:'VERSION',mode:'100644',size:5}
    ]},'',[{path:main}],{[main]:src},async key=>{reads.push(key);return data})
    return {reads,frozen:v?.sources[path]}
  }
  for(const data of ['1.2.0.dev\n','v0.2.3\r\n','2.8.0+cpu','1.0rc1'])assert.deepEqual(await check(data),{reads:[path],frozen:data})
  for(const data of ['export V=1.0','1.2\nother\n','1.0;pass','2',''])assert.equal((await check(data)).frozen,undefined)
  for(const opts of [{mode:'120000'},{mode:'100755'},{size:97},{truncated:true}])
    assert.deepEqual((await check('1.2',opts)).reads,[])
})

test('version metadata is checked from capture through the installed launcher and graph',async t=>{
  workspace(t)
  const field='src/numbers_demo/meta/VERSION.txt'
  const data=await project({...modules,[field]:'2.0.0\n',
    'src/numbers_demo/common.py':['from pathlib import Path',
      'VERSION=(Path(__file__).parent / "meta" / "VERSION.txt").read_text().strip()',
      'def numeric(x): return int(x) + int(VERSION.split(".")[0])'].join('\n')},{tableSizes:true})
  assert.equal(data.repoProbe.pythonProjects.sources[field],'2.0.0\n')
  const bad=structuredClone(data)
  bad.repoProbe.pythonProjects.sources[field]='3.0.0\n'
  assert.throws(()=>parsePaperInput({materials:[bad],targetType:'auto'}),/digest mismatch/)
  const result=await build(data)
  assertPaperGraph(result.graph)
  const node=result.graph.nodes[0],asset=node.pythonProject.files.find(f=>f.path===field)
  const check=cli(['install','verify',node.entryId,'--json'])
  assert.equal(check.checks[0].check.status,'passed')
  const details=cli(['install',node.entryId,'--no-user-path','--allow-unreviewed','--json']).plan.details
  assert.equal(details.sourceEvidence[field],asset.sha256)
  if(process.platform==='win32')return
  const invoke=()=>spawnSync(details.shimPath,['--json','{"x":7}'],{encoding:'utf8',timeout:10000})
  assert.deepEqual(JSON.parse(invoke().stdout),{result:13})
  writeFileSync(join(details.providerPath,'modules',field),'9.0.0\n')
  assert.match(invoke().stderr,/reviewed Python module changed/)
})

test('only a literal read of a small pinned label dictionary is eligible for Python source capture',async()=>{
  const {freezePythonProjects,labelTablePath}=await import('../commands/create/paper2plugin/python-project.ts')
  const {importRefs}=await import('../commands/create/paper2plugin/python-entries.ts')
  const entry='pkg/read.py',path='data/demo_classes.json'
  const code=['import json','from pathlib import Path','base = Path(__file__).parent.resolve()',
    'CLASSES = json.load(open(base / "../data/demo_classes.json", "r", encoding="utf-8"))',
    'OTHER = json.load(open(base / "../secrets.json"))',
    'ESCAPE = json.load(open(base / "../../outside_labels.json"))',
    'PARENT = json.load(open(base / "nested/../unsafe_labels.json"))',
    'DYNAMIC = json.load(open(base / name))',
    'def use(x):','    EXTRA = json.load(open(base / "doc_classes.json"))','    return x'].join('\n')
  const scans=await importRefs({[entry]:code})
  assert.deepEqual(scans.get(entry).tables,[path,'secrets.json'])
  for (const v of ['../labels.json','profile/credentials.json','private/labels.json','config_labels.json',
    'data/subjects.json','aux/labels.json','profiles/.local/classes.json','../secret.py']) assert(!labelTablePath(v))
  const table='{"small":0,"medium":2,"group":[0,2],"other":"default"}\n'
  async function read({mode='100644',size=Buffer.byteLength(table),truncated=false,data=table,git=false}={}) {
    const rows=[{type:'blob',path:entry,mode:'100644'},{type:'blob',path:'pkg/__init__.py',mode:'100644'},...['secrets.json',path].map(path=>({path,type:'blob',mode,...(git?{sha}: {size})}))]
    const requests=[]
    const value=await freezePythonProjects({tree:rows,truncated},'',[{path:entry}],{[entry]:code},async f=>{
      if(f==='pkg/__init__.py') return ''
      requests.push(f)
      assert.equal(f,path)
      return data
    })
    return {requests,value}
  }
  const good=await read()
  assert.deepEqual(await read({git:true}),good)
  assert.deepEqual(good.requests,[path])
  assert.equal(good.value.sources[path],table)
  assert.deepEqual(good.value.projects[entry].files.map(x=>x.path).filter(f=>!f.endsWith('__init__.py')),[entry,path])
  for(const bad of [{mode:'120000'},{mode:'100755'},{truncated:true},{size:20000},{size:0}]) {
    const check=await read(bad)
    assert.deepEqual(check.requests,[])
  }
  for (const data of ['{"x":1,"x":2}','{"x":"https://private.invalid"}','{"x":[1,"text"]}',
    '{"x":{"field":1}}','{"__proto__":2}','{"x":null}','[]','{"x":1e20}','{"x":-1}',table+' '.repeat(16384)]) {
    const {value}=await read({data})
    assert(!value?.sources[path])
  }
})

test('pinned JSON label tables are verified with Python code on install and each launch',async t=>{
  const dir=workspace(t)
  const field='src/numbers_demo/data/demo_labels.json',table='{"item":2,"group":[2,3]}\n'
  const data=await project({...modules,[field]:table,
    'src/numbers_demo/common.py':['from pathlib import Path','import json','base=Path(__file__).parent.resolve()',
      'LABELS=json.load(open(base / "data" / "demo_labels.json"))',
      'def numeric(x): return int(x) + LABELS["item"]'].join('\n')},{tableSizes:true})
  const bundle=data.repoProbe.pythonProjects
  assert.equal(bundle.sources[field],table)
  const bad=structuredClone(data)
  bad.repoProbe.pythonProjects.sources[field]='{"item":1}'
  assert.throws(()=>parsePaperInput({materials:[bad],targetType:'auto'}),/digest mismatch/)
  const result=await build(data)
  assertPaperGraph(result.graph)
  const node=result.graph.nodes[0],entryId=node.entryId
  assert.equal(node.runStatus,'formal')
  const asset=node.pythonProject.files.find(f=>f.path===field)
  assert(asset)
  const proof=cli(['install','verify',entryId,'--json'])
  assert.equal(proof.checks[0].check.status,'passed')
  const details=cli(['install',entryId,'--no-user-path','--allow-unreviewed','--json']).plan.details
  assert.equal(details.sourceEvidence[field],asset.sha256)
  assert(details.providerPath.startsWith(dir))
  if(process.platform==='win32') return
  const invoke=()=>spawnSync(details.shimPath,['--json','{"x":7}'],{encoding:'utf8',timeout:10000})
  const first=invoke()
  assert.equal(first.status,0,first.stderr)
  assert.deepEqual(JSON.parse(first.stdout),{result:13})
  writeFileSync(join(details.providerPath,'modules',field),'{"item":4}')
  assert.match(invoke().stderr,/reviewed Python module changed/)
})

test('a reviewed empty startup directory survives installation and repeated JSON invocations',async t=>{
  if(process.platform==='win32')return t.skip('uses a POSIX launcher')
  workspace(t)
  const source=['from pathlib import Path','here=Path(__file__).resolve().parent',
    'cache=here / "session_cache"','if not cache.exists():','    cache.mkdir()',
    'def add(x,y): return x+y'].join('\n')
  const {graph}=await build(await project({...modules,[entry]:source}))
  const id=graph.nodes[0].entryId
  const {plan:{details}}=cli(['install',id,'--no-user-path','--allow-unreviewed','--json'])
  const invoke=()=>spawnSync(details.shimPath,['--json','{"x":7,"y":3}'],{encoding:'utf8',timeout:10000})
  for(let i=0;i<2;i++){
    const r=invoke()
    assert.equal(r.status,0,r.stderr)
    assert.deepEqual(JSON.parse(r.stdout),{result:10})
  }
  const path=join(details.providerPath,'modules',graph.nodes[0].pythonProject.startupDirectories[0])
  writeFileSync(join(path,'unexpected.txt'),'x')
  const extra=invoke()
  assert.notEqual(extra.status,0)
  assert.match(extra.stderr,/unexpected Python module|nonempty Python startup directory/)
})

test('only literal, source-relative cache leaves can extend the reviewed empty layout',async()=>{
  const {importRefs}=await import('../commands/create/paper2plugin/python-entries.ts')
  const {validStartupDirectories}=await import('../commands/create/paper2plugin/python-project.ts')
  const source=['import os','here=os.path.dirname(os.path.abspath(__file__))',
    'base=os.path.dirname(os.path.dirname(here))','folder=os.path.join(base,"cache")',
    'out=os.path.join(folder,"indices")','os.makedirs(out,exist_ok=True)'].join('\n')
  const dirs=async s=>(await importRefs({[entry]:s})).get(entry).directories
  const expected=['src/cache/indices']
  assert.deepEqual(await dirs(source),expected)
  for(const [before,after] of [['"indices"','"../other"'],['"indices"','"__pycache__"'],['"indices"','input()'],
    ['"cache"','"data"'],['"cache"','"/tmp"'],['"cache"','"cache","nested"'],['exist_ok=True','exist_ok=False'],
    ['import os','import os as alias'],['import os','import os\n__file__="different.py"'],['os.path.abspath(__file__)','root'],
    ['here=os.path.dirname(os.path.abspath(__file__))','here=os.path.dirname(os.path.dirname(os.path.dirname(__file__)))']])
    assert.deepEqual(await dirs(source.replace(before,after)),[],after)
  const files=[{path:entry}]
  assert.ok(validStartupDirectories(files,expected))
  for(const path of ['src/cache/indices.py','src/cache/indices/c.py','src/cache.py','src/CACHE/__init__.py'])
    assert.equal(validStartupDirectories([...files,{path}],expected),false)
  for(const folder of ['src/cache/not-an-id','src/cache/indices/data','src/other/cache/indices','src/../cache/indices'])
    assert.equal(validStartupDirectories(files,[folder]),false)
})

test('an approved empty cache leaf can start twice in the read-only Python adapter',{
  skip:process.env.DSH_MED_TEST_PAPER_WHEELS!=='1' || process.platform!=='linux' || !existsSync('/usr/bin/bwrap')
},async t=>{
  workspace(t)
  const prior=process.env.DSH_MED_PYTHON_PROBE_SANDBOX
  t.after(()=>{
    if(prior===undefined)delete process.env.DSH_MED_PYTHON_PROBE_SANDBOX
    else process.env.DSH_MED_PYTHON_PROBE_SANDBOX=prior
  })
  process.env.DSH_MED_PYTHON_PROBE_SANDBOX='bwrap'
  const source=['import os','here=os.path.dirname(os.path.abspath(__file__))',
    'root=os.path.dirname(os.path.dirname(os.path.dirname(here)))',
    'shared=os.path.join(root,"cache")','bucket=os.path.join(shared,"lookup")',
    'if not os.path.exists(bucket):','    os.makedirs(bucket,exist_ok=True)',
    'def add(x,y): return x+y'].join('\n')
  const raw=await project({...modules,[entry]:source})
  const {graph}=await build(raw)
  const [node]=graph.nodes
  assert.equal(node.runStatus,'formal')
  assert.deepEqual(node.pythonProject.startupDirectories,['cache/lookup'])
  const {sourceOffer}=await import('../commands/create/paper2plugin/python-revision.ts')
  const after=raw.repoProbe,before=structuredClone(after)
  const python=after.pythonEntries.find(row=>after.pythonProjects.projects[row.path]?.entry===entry)
  assert(python)
  delete before.pythonProjects.projects[python.path].startupDirectories
  const layout=sourceOffer(before,after,python)
  assert.deepEqual(layout.summary.added,[])
  assert.deepEqual(layout.summary.newDirectories,['cache/lookup'])
  assert.equal(sourceOffer(after,before,python),undefined)
  const verified=cli(['install','verify',node.entryId,'--json'])
  assert.equal(verified.checks[0].check.status,'passed')
  const unsafe=source+'\nopen(os.path.join(bucket,"state"),"w").close()\n'
  const refusal=await build(await project({...modules,[entry]:unsafe}),2)
  assert.equal(refusal.graph.nodes[0].runStatus,'candidate')
})

const groupedSources={
  'pkg/__init__.py':'',
  'pkg/directories.py':[
    'import os','ROOT=os.path.dirname(os.path.dirname(__file__))',
    'BASE=os.path.join(ROOT,"session")',
    'OUT=os.path.join(BASE,"events")',
    'TEMP=os.path.join(ROOT,"worker",".scratch")',
    'for dest in (BASE, OUT, TEMP):',
    '    os.makedirs(dest,exist_ok=True)',
    'def folder(part):',
    '    return os.path.abspath(os.path.join(ROOT,os.path.expanduser(part)))',
    'LOCAL=folder(os.getenv("EXAMPLE_CACHE","local"))',
    'VERSION="r3"',
    'for item in [os.path.join(LOCAL,"index",VERSION)]:',
    '    os.makedirs(item,exist_ok=True)'
  ].join('\n'),
  'pkg/paths.py':'import os\nSTORE=os.path.join(os.path.dirname(os.path.dirname(__file__)),"session")',
  'pkg/logging_tools.py':[
    'import logging, os','from pkg.paths import STORE',
    'def writer(file):','    dest=os.path.join(STORE,file)',
    '    os.makedirs(os.path.dirname(dest),exist_ok=True)',
    '    handler=logging.FileHandler(dest)',
    '    return handler'
  ].join('\n'),
  'tool.py':[
    'import os','import pkg.directories','from pkg.logging_tools import writer',
    'logger=writer(os.path.join("events","start.log"))','def add(x,y): return x+y'
  ].join('\n')
}

const literalDirectory={
  'tool.py':'from pkg.options import OUTPUT\ndef ready(): return OUTPUT.is_dir()\n',
  'pkg/__init__.py':'',
  'pkg/options.py':['from pathlib import Path','BASE=Path(__file__).parent.parent',
    'OUTPUT=BASE / "local" / "reports" / "summary"','OUTPUT.mkdir(parents=True, exist_ok=True)'].join('\n')
}

test('literal recursive mkdir accepts only source-relative, idempotent, empty subtrees',async()=>{
  const {startupGroups}=await import('../commands/create/paper2plugin/python-entries.ts')
  const {directoryClue}=await import('../commands/create/paper2plugin/python-revision.ts')
  const {validStartupDirectories}=await import('../commands/create/paper2plugin/python-project.ts')
  const file='pkg/options.py',entry='tool.py',paths=['local/reports/summary']
  const expected=[{file,line:4,paths,logs:[]}]
  assert.deepEqual(await startupGroups(literalDirectory,entry),expected)
  assert.deepEqual(await directoryClue(file+'#L4',literalDirectory,{entry,newDirectories:paths}),
    {kind:'directory-group',paths,logs:[]})
  const files=Object.keys(literalDirectory).map(path=>({path}))
  assert(validStartupDirectories(files,paths,undefined,expected))
  for(const path of ['local.py','local/reports.py','local/reports/summary/notes.txt'])
    assert(!validStartupDirectories([...files,{path}],paths,undefined,expected))
  for(const [a,b] of [['parents=True','parents=False'],['parents=True','parents=flag'],['exist_ok=True','mode=1'],
    ['exist_ok=True','exist_ok=1'],['.parent.parent','.parent.parent.parent'],['"summary"','".."'],
    ['"summary"','subpath'],['OUTPUT.mkdir','if enabled: OUTPUT.mkdir'],['OUTPUT.mkdir','OUTPUT=other\nOUTPUT.mkdir'],
    ['from pathlib import Path','from other import Path'],['BASE=','__file__="tmp"\nBASE=']])
    assert.deepEqual(await startupGroups({...literalDirectory,[file]:literalDirectory[file].replace(a,b)},entry),[],b)
  assert.deepEqual(await startupGroups({...literalDirectory,'pathlib.py':'# shadow'},entry),[])
})

test('literal recursive mkdir works in a sandbox without allowing writes to the source tree',{
  skip:process.env.DSH_MED_TEST_PAPER_WHEELS!=='1' || process.platform!=='linux' || !existsSync('/usr/bin/bwrap')
},async t=>{
  workspace(t)
  const before=process.env.DSH_MED_PYTHON_PROBE_SANDBOX
  t.after(()=>{if(before===undefined) delete process.env.DSH_MED_PYTHON_PROBE_SANDBOX
    else process.env.DSH_MED_PYTHON_PROBE_SANDBOX=before})
  process.env.DSH_MED_PYTHON_PROBE_SANDBOX='bwrap'
  const run=async (files,code=0)=>build(await project(files,{entry:'tool.py'}),code)
  const [node]=(await run(literalDirectory)).graph.nodes
  assert.equal(node.runStatus,'formal')
  assert.deepEqual(node.pythonProject.startupDirectories,['local/reports/summary'])
  assert(!node.pythonProject.startupLogDirectories)
  const invalid={...literalDirectory,'pkg/options.py':literalDirectory['pkg/options.py']+
    '\n(OUTPUT/"write.txt").write_text("test")'}
  assert.equal((await run(invalid,2)).graph.nodes[0].runStatus,'candidate')
})

test('grouped startup binds literal directories to one source line and only a verified diagnostic sink',async()=>{
  const {startupGroups}=await import('../commands/create/paper2plugin/python-entries.ts')
  const {directoryClue}=await import('../commands/create/paper2plugin/python-revision.ts')
  const {checkStartupGroups}=await import('../commands/create/paper2plugin/python-startup-groups.ts')
  const {validStartupDirectories}=await import('../commands/create/paper2plugin/python-project.ts')
  const main='tool.py',file='pkg/directories.py'
  const groups=await startupGroups(groupedSources,main)
  const paths=['session/events','worker/.scratch'],logs=['session/events']
  assert.deepEqual(groups,[{file,line:7,paths,logs},{file,line:13,paths:['local/index/r3'],logs:[]}])
  const changes={entry:main,newDirectories:['local/index/r3','worker/.scratch'],newLogDirectories:logs}
  const at=file+'#L7'
  assert.deepEqual(await directoryClue(at,groupedSources,changes),{kind:'directory-group',paths,logs})
  assert.equal(await directoryClue(file+'#L6',groupedSources,changes),undefined)
  assert.equal(await directoryClue(at,groupedSources,{...changes,newLogDirectories:[]}),undefined)
  const files=Object.keys(groupedSources).map(path=>({path}))
  const meta={files,startupDirectories:changes.newDirectories,startupLogDirectories:logs,startupGroups:groups}
  checkStartupGroups(meta)
  assert.throws(()=>checkStartupGroups({...meta,startupDirectories:['local/index/r3']}))
  assert.throws(()=>checkStartupGroups({...meta,startupGroups:[groups[0],groups[0]]}))
  assert.throws(()=>checkStartupGroups({...meta,startupGroups:[{...groups[0],file:'lost.py'}]}))
  assert(validStartupDirectories(files,changes.newDirectories,logs,groups))
  for (const path of ['worker.py','worker/.scratch/extra','Local/index/r3/data','local/index.py'])
    assert(!validStartupDirectories([...files,{path}],changes.newDirectories,logs,groups),path)
  const revise=async (path,a,b)=>startupGroups({...groupedSources,[path]:groupedSources[path].replace(a,b)},main)
  for (const [a,b] of [['".scratch"','"../escape"'],['".scratch"','".git"'],['"worker"','"/tmp"'],
    ['"events"','input()'],['"events"','os.getenv("X")'],['exist_ok=True','exist_ok=False'],
    ['(BASE, OUT, TEMP)','(BASE, OUT, OUT)'],['for dest','OUT="elsewhere"\nfor dest'],
    ['import os','import os\n__file__="different.py"'],['import os','import os\nos=object()']])
    assert(!(await revise(file,a,b)).some(g=>g.line<10),b)
  for (const [a,b] of [['"local"','"../../data"'],['"local"','input()'],['"r3"','os.getenv("VERSION")'],
    ['os.path.expanduser(part)','other(part)']])
    assert.equal((await revise(file,a,b)).length,1)
  for (const [path,a,b] of [[main,'"start.log"','"report.json"'],[main,'"events"','"other"'],
    ['pkg/logging_tools.py','FileHandler(dest)','FileHandler(external)'],
    ['pkg/logging_tools.py','exist_ok=True','exist_ok=False'],['pkg/paths.py','"session"','"elsewhere"']])
    assert.deepEqual((await revise(path,a,b))[0].logs,[],b)
  assert.deepEqual((await startupGroups({...groupedSources,'other/pkg/paths.py':groupedSources['pkg/paths.py']},main))[0].logs,[])
})

test('grouped startup rechecks declarations and keeps runtime outputs out of the installed tree',{
  skip:process.env.DSH_MED_TEST_PAPER_WHEELS!=='1' || process.platform!=='linux' || !existsSync('/usr/bin/bwrap')
},async t=>{
  workspace(t)
  const before=process.env.DSH_MED_PYTHON_PROBE_SANDBOX
  t.after(()=>{
    if (before===undefined) delete process.env.DSH_MED_PYTHON_PROBE_SANDBOX
    else process.env.DSH_MED_PYTHON_PROBE_SANDBOX=before
  })
  process.env.DSH_MED_PYTHON_PROBE_SANDBOX='bwrap'
  const run=async (files,code=0)=>build(await project(files,{entry:'tool.py'}),code)
  const {graph}=await run(groupedSources)
  const [node]=graph.nodes
  assert.equal(node.runStatus,'formal')
  assert.deepEqual(node.pythonProject.startupDirectories,['local/index/r3','worker/.scratch'])
  assert.deepEqual(node.pythonProject.startupLogDirectories,['session/events'])
  assert.equal(node.pythonProject.startupGroups.length,2)
  const {plan:{details}}=cli(['install',node.entryId,'--no-user-path','--allow-unreviewed','--json'])
  assert(!existsSync(join(details.providerPath,'modules','session','events','start.log')))
  const tampered=structuredClone(graph)
  tampered.nodes[0].pythonProject.startupGroups[0].logs=[]
  assert.throws(()=>assertPaperGraph(tampered))
  const repeated=await run(groupedSources)
  assert.equal(repeated.graph.nodes[0].origin,'reuse')
  assert.equal(repeated.graph.nodes[0].entryId,node.entryId)
  const denied=await run({...groupedSources,'tool.py':groupedSources['tool.py']+
    '\nopen(os.path.join(os.path.dirname(__file__),"session","events","output.json"),"w").close()\n'},2)
  assert.notEqual(denied.graph.nodes[0].origin,'reuse')
  assert.notEqual(denied.graph.nodes[0].entryId,node.entryId)
  assert.equal(denied.graph.nodes[0].runStatus,'candidate')
})

const loggingSource=['import os, logging','from pathlib import Path',
  'root=Path(str(os.path.join(os.path.abspath(os.path.dirname(__file__))))).absolute().parent',
  'folder=os.path.join(root,"state","logs")',
  'if not os.path.exists(folder): os.makedirs(folder)',
  'report=os.path.join(folder,"run_{}.log".format("id"))',
  'if os.path.exists(report): raise RuntimeError("reused log path")',
  'logging.basicConfig(filename=report,level=logging.INFO)',
  'logging.info("ready")','def add(x,y): return x+y'].join('\n')

test('startup location must identify exactly one mkdir for an approved directory in that source file',async()=>{
  const {directoryClue}=await import('../commands/create/paper2plugin/python-revision.ts')
  const sources={[entry]:loggingSource},path='src/numbers_demo/state/logs',changes={newLogDirectories:[path]}
  assert.deepEqual(await directoryClue(entry+'#L5',sources,changes),{path,kind:'diagnostic-log'})
  for(const where of [undefined,'other.py#L5',entry+'#L8',entry+'#L05'])
    assert.equal(await directoryClue(where,sources,changes),undefined)
  assert.equal(await directoryClue(entry+'#L5',sources,{newDirectories:[path]}),undefined)
  assert.equal(await directoryClue(entry+'#L5',{[entry]:loggingSource.replace('os.makedirs(folder)','os.makedirs(folder); os.makedirs(folder)')},changes),undefined)
  assert.equal(await directoryClue(entry+'#L5',{[entry]:loggingSource.replace('os.makedirs(folder)','print("os.makedirs(folder)")')},changes),undefined)
})

test('only literal source-relative logging paths with an explicit logger and mkdir use temporary storage',async()=>{
  const {validStartupLogs}=await import('../commands/create/paper2plugin/python-project.ts')
  const {importRefs}=await import('../commands/create/paper2plugin/python-entries.ts')
  const logs=async text=>(await importRefs({[entry]:text})).get(entry)?.logs
  const expected=['src/numbers_demo/state/logs']
  assert.deepEqual(await logs(loggingSource),expected)
  for(const [from,to] of [['"state"','input()'],['"logs"','"../log"'],['"logs"','"/tmp"'],
    ['import os, logging','import os'],['__file__','variable'],['.log"','.py"'],['.log"','/out.txt"'],
    ['from pathlib import Path','Path=wrapper'],['os.makedirs(folder)','pass'],['filename=report','filename=another'],
    ['os.path.dirname(__file__)','os.path.dirname(os.environ["OUTPUT"])']])
    assert.equal(await logs(loggingSource.replace(from,to)),undefined,to)
  const files=[{path:entry}]
  assert(validStartupLogs(files,expected))
  for(const name of ['src/numbers_demo/state/logs.py','src/numbers_demo/state/LOGS/a.py','src/numbers_demo/state.py'])
    assert(!validStartupLogs([...files,{path:name}],expected))
  for(const bad of [['../log'],['/usr/bin'],['__pycache__'],[...expected,...expected],['source/else/logs']])
    assert(!validStartupLogs(files,bad))
  assert(!validStartupLogs(files,expected,['src/numbers_demo/state']))
})

test('import-time argument feedback requires the exact dependency and a parser in the frozen source',async()=>{
  const {argumentClue}=await import('../commands/create/paper2plugin/python-revision.ts')
  const file='settings.py',source='import argparse\np=argparse.ArgumentParser()\nconfig=vars(p.parse_args())\n'
  const sources={[file]:source}
  assert.deepEqual(await argumentClue('main.py',[file],sources),{during:'function-import',probeOption:'--help',readers:[file]})
  assert.equal(await argumentClue('main.py',undefined,sources),undefined)
  assert.equal(await argumentClue(file,[file],sources),undefined)
  assert.equal(await argumentClue('main.py',[file,'unreviewed.py'],sources),undefined)
  assert.equal(await argumentClue('main.py',[file],{[file]:'print("p.parse_args()")'}),undefined)
})

test('single file unconditional import writes declare outputs while conditional writes still need review',async t=>{
  workspace(t)
  for(const [line,folder] of [
    ['open("private-dir/report.json","w")','private-dir'],
    ['import json\njson.dump({}, open("private_outputs/result.json", mode="w"), indent=2)','private_outputs'],
  ]){
    const result=await build(line+'\n'+py)
    const [node]=result.graph.nodes
    assert.equal(result.components[0].status,'formal')
    assert.deepEqual(node.pythonProject.importOutputDirectories,[folder])
    assert.equal(node.pythonStartupCondition,undefined)
  }
})

test('only verified module-level literal writes can suggest private import output directories',async()=>{
  const {importRefs}=await import('../commands/create/paper2plugin/python-entries.ts')
  const {validImportOutputs}=await import('../commands/create/paper2plugin/python-project.ts')
  const {directoryClue}=await import('../commands/create/paper2plugin/python-revision.ts')
  const source=['import json','json.dump({}, open("reports/summary.json","w"))',
    'with open("logs/v1/count.txt",mode="wt") as sink: sink.write("0")',
    'open("results/value.csv","wb").write(b"1")',
    'def f(): open("function/keep","w")','if flag: open("conditional/value","w")',
    'open("input/data","r")','open("cache/state","a")','open("mixed/state","w+")',
    'open("/tmp/out","w")','open("../escape/value","w")','open("safe/../escape","w")',
    'open("unknown/"+filename,"w")','open("meta/path",mode)','open("here","w")'].join('\n')
  const files={[entry]:source,'shadow.py':'open = writer\nopen("other/out","w")'}
  const scanned=await importRefs(files)
  assert.deepEqual(scanned.get(entry).outputLines,[[2,'reports'],[3,'logs/v1'],[4,'results']])
  assert.equal(scanned.get('shadow.py').outputLines,undefined)
  assert(validImportOutputs(['reports','reports/raw']))
  for (const invalid of [[],['../out'],['/private'],['cache\\out'],['__init__'],['aux'],['a/b/c/d/e'],['X','x'],['z','a']])
    assert.equal(validImportOutputs(invalid),false)
  const changes={entry,newImportOutputs:['reports']}
  assert.deepEqual(await directoryClue(entry+'#L2',files,changes),{kind:'import-output',path:'reports'})
  for (const line of [1,3,7,100]) assert.equal(await directoryClue(entry+'#L'+line,files,changes),undefined)
  assert.equal(await directoryClue(entry+'#L2',files,{...changes,entry:'other.py'}),undefined)
})

test('function import outputs are private and disposable while real calls keep the caller directory',{
  skip:process.env.DSH_MED_TEST_PAPER_WHEELS!=='1' || process.platform!=='linux' || !existsSync('/usr/bin/bwrap')
},async t=>{
  const cwd=workspace(t)
  const prior=process.env.DSH_MED_PYTHON_PROBE_SANDBOX
  t.after(()=>{
    if(prior===undefined) delete process.env.DSH_MED_PYTHON_PROBE_SANDBOX
    else process.env.DSH_MED_PYTHON_PROBE_SANDBOX=prior
  })
  process.env.DSH_MED_PYTHON_PROBE_SANDBOX='bwrap'
  const source=['from .ops import combine','import os, json','scratch=os.getcwd()',
    'json.dump({},open("reports/summary.json","w"))',
    'def add(x:int,y:int=2)->int:',
    '    assert not os.path.exists(scratch)',
    '    with open("delivered.txt","w") as f: f.write(str(x+y))',
    '    return combine(x,y)',''].join('\n')
  const {graph}=await build(await project({...modules,[entry]:source}))
  const [node]=graph.nodes
  assert.equal(node.runStatus,'formal')
  assert.deepEqual(node.pythonProject.importOutputDirectories,['reports'])
  const {plan:{details}}=cli(['install',node.entryId,'--no-user-path','--allow-unreviewed','--json'])
  mkdirSync(join(cwd,'reports'))
  const previous=join(cwd,'reports','summary.json')
  writeFileSync(previous,'keep caller data')
  for (const x of [3,5]) {
    const result=spawnSync(details.shimPath,['--json',JSON.stringify({x})],{cwd,encoding:'utf8',timeout:10000})
    assert.equal(result.status,0,result.stderr)
    assert.deepEqual(JSON.parse(result.stdout),{result:x+2})
    assert.equal(readFileSync(previous,'utf8'),'keep caller data')
    assert.equal(readFileSync(join(cwd,'delivered.txt'),'utf8'),String(x+2))
  }
  const missing=source.replace('scratch=os.getcwd()', 'scratch=os.getcwd()\nopen("reports/required.json","r").close()')
  const failure=await build(await project({...modules,[entry]:missing}),2)
  assert.equal(failure.graph.nodes[0].runStatus,'candidate')
  assert.match(failure.components[0].reason,/FileNotFoundError/)
})

test('pinned rescans isolate argv only for byte-identical prior declarations and leave normal discovery unchanged',async t=>{
  const dir=workspace(t)
  const marker=join(dir,'not-executed')
  const code=['import argparse','parser=argparse.ArgumentParser()','opts=parser.parse_args()',
    'def add(x,y): return x+y','def unrelated(): return 2',
    'open('+JSON.stringify(marker)+',"w").close()',''].join('\n')
  const {discoverPython}=await import('../commands/create/paper2plugin/python-discovery.ts')
  const {reviewedFunctionScan}=await import('../commands/create/paper2plugin/python-revision.ts')
  const [old]= (await inspectPythonFiles({'tool.py':code},'declarations')).filter(d=>d.name==='add')
  const probe={revision:sha,samples:{'tool.py':code},pythonEntries:[old],pythonProjects:{projects:{'tool.py':{}}}}
  const task=await reviewedFunctionScan(probe,old)
  assert.deepEqual(task.reviewedFunctions,[old])
  const scan=(s,opts={})=>discoverPython(['tool.py'],async()=>s,root,'',opts)
  assert.deepEqual((await scan(code)).entries.map(e=>e.name),[null])
  assert.deepEqual((await scan(code,task)).entries,[old])
  assert.deepEqual((await scan(code+'\n',task)).entries,[])
  assert.deepEqual((await scan(code,{reviewedFunctions:[{...old,name:'other'}]})).entries,[])
  assert.deepEqual(await reviewedFunctionScan(probe,{...old,signature:'def add(x):'}),{})
  assert.deepEqual(await reviewedFunctionScan(probe,{...old,name:null}),{})
  assert(!existsSync(marker))
})

test('write-only diagnostic logs require a literal relative directory and do not create input directories',async()=>{
  const {importRefs}=await import('../commands/create/paper2plugin/python-entries.ts')
  const code=['import argparse,logging','p=argparse.ArgumentParser()','p.add_argument("--label",default="dev")',
    'args=p.parse_args()','logging.basicConfig(filename=f"./results/{args.label}.log", filemode="w")'].join('\n')
  const scan=async text=>(await importRefs({'run.py':text})).get('run.py').outputLines
  assert.deepEqual(await scan(code),[[5,'results']])
  assert.deepEqual(await scan(code.replace('f"./results/{args.label}.log"','"out/run.log"')),[[5,'out']])
  const wrapped=['import argparse,logging','class Options:', '    def __init__(self): self.parse()',
    '    def parse(self):', '        p=argparse.ArgumentParser()', '        p.add_argument("--label",default="tag")',
    '        self.label=p.parse_args().label','args=Options()',code.split('\n').at(-1)].join('\n')
  const copied=wrapped.replace('self.label=p.parse_args().label','self.flags=p.parse_args()\n        self.label=self.flags.label')
  assert.deepEqual(await scan(copied),[[10,'results']])
  for(const bad of [code.replace('filemode="w"','filemode="a"'),code.replace('./results/','../'),
    code.replace('p.add_argument','other=argparse.ArgumentParser()\nother.add_argument'),
    code.replace('args=p.parse_args()','config=p.parse_args()\nargs=other()'),
    code.replace('p.add_argument','def unrelated():\n    p.add_argument'),
    code.replace('args=p.parse_args()','args=p.parse_known_args()'),
    copied.replace('p.add_argument','other.add_argument'),
    copied.replace('args=Options()','config=Options()\nargs=other()'),
    code.replace('results/','{args.label}/'),code.replace('args.label','getattr(args,"label")'),
    code.replace('dev','../other'),code.replace('.log','.csv'),code.replace('import argparse,logging','import argparse'),
    code.replace('args.label','args.unknown'),code.replace('args.label','args.label!r')])
    assert.equal(await scan(bad),undefined)
})

test('a named CLI imports its own argv parser and logs in temporary storage before running the original function',{
  skip:process.env.DSH_MED_TEST_PAPER_WHEELS!=='1' || process.platform!=='linux' || !existsSync('/usr/bin/bwrap')
},async t=>{
  const root=workspace(t)
  const prior=process.env.DSH_MED_PYTHON_PROBE_SANDBOX
  t.after(()=>{
    if(prior===undefined)delete process.env.DSH_MED_PYTHON_PROBE_SANDBOX
    else process.env.DSH_MED_PYTHON_PROBE_SANDBOX=prior
  })
  process.env.DSH_MED_PYTHON_PROBE_SANDBOX='bwrap'
  const code=['import argparse,logging,os','p=argparse.ArgumentParser()','p.add_argument("--label",type=str,default="test")',
    'args=p.parse_args()','logging.basicConfig(filename=f"./reports/{args.label}.log",filemode="w")',
    'def add(x:int,y:int=2)->int:', '    return [x+y,args.label,os.getcwd()]',''].join('\n')
  const file='example.py'
  const data=async src=>{
    const reviewedFunctions=(await inspectPythonFiles({[file]:src},'declarations')).filter(e=>e.name==='add')
    return project({[file]:src},{entry:file,scan:{reviewedFunctions}})
  }
  const {graph}=await build(await data(code))
  const [node]=graph.nodes
  assert.equal(node.runStatus,'formal')
  assert.deepEqual(node.pythonProject.importArgumentReaders,[file])
  assert.deepEqual(node.pythonProject.importOutputDirectories,['reports'])
  const {plan:{details}}=cli(['install',node.entryId,'--no-user-path','--allow-unreviewed','--json'])
  const r=spawnSync(details.shimPath,['--json','{"x":5,"y":3}'],{cwd:root,encoding:'utf8',timeout:10000})
  assert.equal(r.status,0,r.stderr)
  assert.deepEqual(JSON.parse(r.stdout),{result:[8,'test',root]})
  assert(!existsSync(join(root,'reports')))
  const failed=await build(await data(code.replace('default="test"','required=True')),2)
  assert.equal(failed.graph.nodes[0].runStatus,'candidate')
  assert.match(failed.components[0].reason,/必填选项/)
})

test('function arguments stay with the adapter when a project module parses argv during import',{
  skip:process.env.DSH_MED_TEST_PAPER_WHEELS!=='1' || process.platform!=='linux' || !existsSync('/usr/bin/bwrap')
},async t=>{
  workspace(t)
  const prior=process.env.DSH_MED_PYTHON_PROBE_SANDBOX
  t.after(()=>{
    if(prior===undefined)delete process.env.DSH_MED_PYTHON_PROBE_SANDBOX
    else process.env.DSH_MED_PYTHON_PROBE_SANDBOX=prior
  })
  process.env.DSH_MED_PYTHON_PROBE_SANDBOX='bwrap'
  const file='src/numbers_demo/common.py'
  const source=['import argparse','p=argparse.ArgumentParser()','p.add_argument("--scale", type=int, default=1)',
    'settings=vars(p.parse_args())','def numeric(x): return int(x)*settings["scale"]',''].join('\n')
  const {graph}=await build(await project({...modules,[file]:source}))
  const [node]=graph.nodes
  assert.equal(node.runStatus,'formal')
  assert.deepEqual(node.pythonProject.importArgumentReaders,[file])
  const {plan:{details}}=cli(['install',node.entryId,'--no-user-path','--allow-unreviewed','--json'])
  const r=spawnSync(details.shimPath,['--json','{"x":8,"y":2}'],{encoding:'utf8',timeout:10000})
  assert.equal(r.status,0,r.stderr)
  assert.deepEqual(JSON.parse(r.stdout),{result:10})
  const required=source.replace('default=1','required=True')
  const failure=await build(await project({...modules,[file]:required}),2)
  assert.equal(failure.graph.nodes[0].runStatus,'candidate')
  assert.match(failure.components[0].reason,/必填选项/)
})

test('a logger starts in a fresh private copy on each invocation and cannot add modules to the installation',{
  skip:process.env.DSH_MED_TEST_PAPER_WHEELS!=='1' || process.platform!=='linux' || !existsSync('/usr/bin/bwrap')
},async t=>{
  workspace(t)
  const prior=process.env.DSH_MED_PYTHON_PROBE_SANDBOX
  t.after(()=>{
    if(prior===undefined)delete process.env.DSH_MED_PYTHON_PROBE_SANDBOX
    else process.env.DSH_MED_PYTHON_PROBE_SANDBOX=prior
  })
  process.env.DSH_MED_PYTHON_PROBE_SANDBOX='bwrap'
  const sample=await project({...modules,[entry]:loggingSource})
  const {graph}=await build(sample)
  validGraph(graph)
  const [node]=graph.nodes
  assert.deepEqual(node.pythonProject.startupLogDirectories,['src/numbers_demo/state/logs'])
  assert.equal(node.runStatus,'formal')
  const {plan:{details}}=cli(['install',node.entryId,'--no-user-path','--allow-unreviewed','--json'])
  const path=join(details.providerPath,'modules',node.pythonProject.startupLogDirectories[0])
  for(let i=0;i<2;i++){
    const r=spawnSync(details.shimPath,['--json','{"x":8,"y":2}'],{encoding:'utf8',timeout:10000})
    assert.equal(r.status,0,r.stderr)
    assert.deepEqual(JSON.parse(r.stdout),{result:10})
    assert(!existsSync(path))
  }
  const extra=loggingSource+'\nopen(os.path.join(folder,"payload.py"),"w").close()\n'
  const unsafe=await build(await project({...modules,[entry]:extra}),2)
  assert.equal(unsafe.graph.nodes[0].runStatus,'candidate')
})

test('shared runtime layout admits only empty, idempotent siblings of the approved log directory',{
  skip:process.env.DSH_MED_TEST_PAPER_WHEELS!=='1' || process.platform!=='linux' || !existsSync('/usr/bin/bwrap')
},async t=>{
  workspace(t)
  const prior=process.env.DSH_MED_PYTHON_PROBE_SANDBOX
  t.after(()=>{
    if(prior===undefined) delete process.env.DSH_MED_PYTHON_PROBE_SANDBOX
    else process.env.DSH_MED_PYTHON_PROBE_SANDBOX=prior
  })
  process.env.DSH_MED_PYTHON_PROBE_SANDBOX='bwrap'
  const {importRefs}=await import('../commands/create/paper2plugin/python-entries.ts')
  const {validStartupDirectories}=await import('../commands/create/paper2plugin/python-project.ts')
  const {directoryClue}=await import('../commands/create/paper2plugin/python-revision.ts')
  const extra=['','parent=os.path.dirname(os.path.dirname(os.path.abspath(__file__)))',
    'output=os.path.join(parent,"state","session","review")','os.makedirs(output,exist_ok=True)'].join('\n')
  const source=loggingSource+extra
  const dirs=['src/numbers_demo/state/session/review']
  const logs=['src/numbers_demo/state/logs']
  const files=[{path:entry}]
  const scan=async src=>(await importRefs({[entry]:src})).get(entry)
  assert.deepEqual((await scan(source)).emptyLeaves,dirs)
  assert.deepEqual(await directoryClue(entry+'#L13',{[entry]:source},{newDirectories:dirs}),{kind:'empty-directory',path:dirs[0]})
  assert(validStartupDirectories(files,dirs,logs))
  assert(!validStartupDirectories(files,dirs))
  assert(!validStartupDirectories(files,['src/numbers_demo/other/session/review'],logs))
  assert(!validStartupDirectories(files,['src/numbers_demo/state/logs/review'],logs))
  assert(!validStartupDirectories([...files,{path:'src/numbers_demo/state/session.py'}],dirs,logs))
  for (const edit of ['exist_ok=False','', 'exist_ok=enabled']) {
    assert.equal((await scan(source.replace('exist_ok=True',edit))).emptyLeaves,undefined)
  }
  const good=await build(await project({...modules,[entry]:source}))
  validGraph(good.graph)
  assert.deepEqual(good.graph.nodes[0].pythonProject.startupDirectories,dirs)
  assert.equal(good.graph.nodes[0].runStatus,'formal')
  const bad=await build(await project({...modules,[entry]:source+'\nopen(os.path.join(output,"report.txt"),"w").close()\n'}),2)
  assert.equal(bad.graph.nodes[0].runStatus,'candidate')
})
