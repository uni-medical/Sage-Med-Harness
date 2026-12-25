// LOCKED: false
import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {existsSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import {githubRepositoryGet,RepositoryError} from '../core/shared/workflow-http.js'
import {assertPublicSource,pinnedBlob,repositoryTree} from '../commands/create/paper2plugin/github-snapshot.js'
import {captureWebOrRepoSource} from '../commands/create/paper2plugin/literature.js'
import {freezePythonProjects,validatePythonProjects} from '../commands/create/paper2plugin/python-project.js'
import {discoverPython} from '../commands/create/paper2plugin/python-discovery.js'
import {inspectPythonFiles,probeCommands,pythonExecutable,validatePythonProbe} from '../commands/create/paper2plugin/python-entries.js'
import {selectRepoCommand} from '../commands/create/paper2plugin/repo-manifests.js'
import {parsePythonCases} from '../commands/create/python-checks.js'
import {wheelLock} from '../commands/create/python-wheels.js'
import {parsePaperInput} from '../commands/create/entry-add-paper.js'

const repo='https://github.com/example/test-tools',sha='7'.repeat(40)
const url=repo+'/tree/'+sha
function fake(files) {
  const tree=Object.keys(files).map(path=>({type:'blob',mode:'100644',path}))
  return async address=>{
    assert.ok(address.includes(sha))
    const key=address.split('/'+sha+'/').at(-1)
    const content=address.endsWith('?recursive=1')?JSON.stringify({sha,tree,truncated:false}):files[key]
    return {status:content===undefined?404:200,bytes:Buffer.from(content??'')}
  }
}
function temp(t) {
  const path=mkdtempSync(join(tmpdir(),'test-pinned-'))
  t.after(()=>rmSync(path,{force:true,recursive:true}))
  return path
}

test('GitHub metadata auth is closed to arbitrary URLs, retries only short throttling windows',async t=>{
  const orig=process.env.GH_TOKEN
  process.env.GH_TOKEN='test-credential'
  t.after(()=>{if(orig===undefined) delete process.env.GH_TOKEN;else process.env.GH_TOKEN=orig})
  const target='https://api.github.com/repos/example/demo/git/trees/'+sha+'?recursive=1'
  let count=0
  const pauses=[]
  const send=async (address,status,reset)=>githubRepositoryGet(address,AbortSignal.timeout(3000),{
    request:async (url,_signal,h)=>{
      count++
      assert.equal(h.authorization,'Bearer test-credential')
      assert.equal(url,target)
      if (count<3) throw new RepositoryError(status,reset)
      return 'ok'
    },pause:async ms=>{pauses.push(ms)}
  })
  for (const bad of ['http://api.github.com/repos/foo/bar/commits/HEAD',target+'#insecure',target+'&next=x',
    target.replace('api.github.com','api.github.com.other.example'),repo+'/commits/HEAD',target.replace('api.', 'user@api.')])
    await assert.rejects(send(bad,429),/invalid repository metadata/)
  assert.equal(count,0)
  assert.equal(await send(target,429,'1'),'ok')
  assert.deepEqual(pauses,[1000,1000])
  for (const [status,delay] of [[401],[403],[429,'60']]) {
    count=0
    await assert.rejects(send(target,status,delay),/GitHub HTTP/)
    assert.equal(count,1)
  }
})

test('repository tree and public blob cache reject wrong revisions, duplicates, truncated trees and wrong bytes',async t=>{
  const dir=temp(t)
  const blob=Buffer.from('hello')
  const id=createHash('sha1').update('blob 5\0hello').digest('hex')
  let reads=0
  const fetch=async()=>{reads++;return blob}
  await pinnedBlob(id,fetch,dir)
  assert.deepEqual(await pinnedBlob(id,fetch,dir),blob)
  assert.equal(reads,1)
  writeFileSync(join(dir,id),'stale')
  assert.deepEqual(await pinnedBlob(id,fetch,dir),blob)
  assert.equal(reads,2)
  await assert.rejects(pinnedBlob(id,async()=>Buffer.from('wrong'),dir),/mismatch/)
  const row={path:'demo.py',type:'blob',mode:'100644'}
  for (const listing of [{sha,truncated:true,tree:[]},{sha:'a'.repeat(40),truncated:false,tree:[]},{sha,truncated:false,tree:[row,row]}])
    await assert.rejects(repositoryTree(repo,sha,async()=>({status:200,bytes:Buffer.from(JSON.stringify(listing))})))
})

test('a source revision keeps independent immutable projects and withholds the entire unsafe closure',async()=>{
  const {sourceRevisionScope}=await import('../commands/create/entry-add-auto.js')
  const marker='T0k'.repeat(12)
  const project=(entry,paths)=>({entry,files:[entry,...paths].map(path=>({path}))})
  const pythonProjects={projects:{
    'left.py':project('left.py',['shared.py','private.py','unused.py']),
    'right.py':project('right.py',['shared.py'])},
    sources:{'shared.py':'def f(): pass','private.py':'configure(api_key="'+marker+'")','unused.py':'x=1'}}
  const repo={repository:'https://github.com/fixture/layout',revision:sha,reads:{},samples:{},manifests:{},pythonProjects}
  const input={materials:[],linkedProbes:[repo],targetType:'auto',reviseTarget:'right'}
  const prior=structuredClone(input)
  const plan={bins:['left','right'].map(ref=>({ref,probeIndex:0,command:{python:{path:ref+'.py'}}})),
    items:[{id:'left',binRef:'left',requires:[]},{id:'right',binRef:'right',requires:[]},
      {id:'invoke-left',requires:['left']},{id:'indirect',requires:['invoke-left']}]}
  const {paper,withheld}=sourceRevisionScope(input,plan)
  assert.deepEqual(input,prior)
  assert.deepEqual([...withheld],['left','invoke-left','indirect'])
  assert.deepEqual(paper.linkedProbes[0].pythonProjects,{
    projects:{'right.py':pythonProjects.projects['right.py']},sources:{'shared.py':'def f(): pass'}})
  assert(!JSON.stringify(paper).includes(marker))
  for(const reviseTarget of withheld)assert.throws(()=>sourceRevisionScope({...input,reviseTarget},plan),/withheld/)
  assert.throws(()=>sourceRevisionScope({...input,linkedProbes:[],materials:[{text:'fixture',repoProbe:repo}]},plan),/original material/)
})

test('full draft disclosure rechecks old linked, attached and direct repository sources without altering them',async()=>{
  const {assertShareablePaperSources}=await import('../commands/create/entry-add-draft.js')
  const {RepositoryCredentialError}=await import('../commands/create/paper2plugin/github-snapshot.js')
  const value='test'.repeat(6)
  const text='configure(api_key="'+value+'")'
  const clean={samples:{},manifests:{},readme:'Run with API_KEY from your environment'}
  assert.doesNotThrow(()=>assertShareablePaperSources({materials:[],linkedProbes:[clean]}))
  for(const content of [{samples:{'main.py':text}},{manifests:{'options.json':text}},
    {readme:text},{pythonProjects:{sources:{'lib.py':text}}}]){
    const probe={...clean,...content}
    for(const input of [{materials:[{repoProbe:probe}]},{materials:[],repositoryProbe:probe},
      {materials:[],linkedProbes:[clean,probe]}]){
      const before=structuredClone(input)
      assert.throws(()=>assertShareablePaperSources(input),e=>e instanceof RepositoryCredentialError&&
        e.message.includes('clean pinned revision')&&!e.message.includes(value))
      assert.deepEqual(input,before)
    }
  }
})

test('sensitive literals without a provider prefix are held before caching or restoring Python',async t=>{
  const {assertShareableSource,RepositoryCredentialError}=await import('../commands/create/paper2plugin/github-snapshot.js')
  const value='Abc12'.repeat(6)
  const held=e=>e instanceof RepositoryCredentialError&&!e.message.includes(value)
  for(const sample of [
    'service(api_key="'+value+'")',
    'os.environ["TOOLS_ACCESS_KEY"] = "'+value+'"',
    'data={"client_secret": "'+value+'"}',
    'MY_API_KEY=b"'+value+'"',
    "Authorization(auth_token = '"+value+"')"
  ])assert.throws(()=>assertShareableSource(sample),held)
  for(const source of ['API_KEY=os.environ["API_KEY"]','API_KEY="YOUR_API_KEY_HERE"',
      'service(api_key=options.token)','expected="'+value+'"'])assert.doesNotThrow(()=>assertShareableSource(source))
  const dir=temp(t)
  const data=Buffer.from('connect(api_key="'+value+'")')
  const sha=createHash('sha1').update('blob '+data.length+'\0').update(data).digest('hex')
  await assert.rejects(pinnedBlob(sha,async()=>data,dir),held)
  assert.equal(existsSync(join(dir,sha)),false)
  writeFileSync(join(dir,sha),data)
  await assert.rejects(pinnedBlob(sha,async()=>assert.fail('no refetch'),dir),held)
  const files={'main.py':'import config\ndef run(x): return x\n','config.py':data.toString(),
    'independent.py':'def other(x): return x\n'}
  const probe=(await captureWebOrRepoSource(url,fake(files),{query:'run other'})).repoProbe
  assert(!JSON.stringify(probe).includes(value))
  assert.match(probe.pythonScanIssue,/凭据/)
  assert(probe.pythonProjects.projects['main.py'].missing.some(p=>p.includes('config')))
  assert.ok(probe.samples['independent.py'])
})

test('repository files containing credential-like literals never enter the cache, scan or frozen import closure', async t=>{
  const dir=temp(t)
  const marker='sk-'+'x'.repeat(48)
  const source='KEY = "'+marker+'"\n'
  const bytes=Buffer.from(source)
  const hash=createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex')
  const rejected=error=>/file withheld/.test(error.message) && !error.message.includes(marker)
  await assert.rejects(pinnedBlob(hash,async()=>bytes,dir),rejected)
  assert.equal(existsSync(join(dir,hash)),false)
  writeFileSync(join(dir,hash),bytes)
  await assert.rejects(pinnedBlob(hash,async()=>assert.fail('do not re-fetch'),dir),rejected)
  for (const prefix of ['github_pat_','ghp_']) assert.throws(()=>assertPublicSource(prefix+'x'.repeat(42)),rejected)
  assert.doesNotThrow(()=>assertPublicSource('task-'+'x'.repeat(40)+'\nreadenv("API_KEY")'))
  const files={'good.py':'def double(x): return x*2\n','runner.py':'from secret import KEY\ndef run(x): return x\n',
    'secret.py':source+'def other(): return 1\n','README.md':source}
  const probe=(await captureWebOrRepoSource(url,fake(files),{query:'run double'})).repoProbe
  assert.match(probe.pythonScanIssue,/凭据/)
  assert(!JSON.stringify(probe).includes(marker))
  assert.ok(probe.samples['good.py'])
  assert.equal(probe.reads['README.md'],'unavailable')
  assert.ok(probe.pythonProjects.projects['runner.py'].missing.some(name=>name.includes('secret')))
})

test('Python input call observations reach routing without changing the executable signature or filtering the index',async()=>{
  const {routeSources}=await import('../commands/create/paper2plugin/route-sources.ts')
  const source=[
    'def process(handler, payload, optional=None):',
    '    if optional: optional()',
    '    return handler(payload.get("name", "").strip())',
    'class Reader:',
    '    def __init__(self, factory): self.client=factory()',
    '    def read(self, lookup, plain):',
    '        if plain: return plain.strip()',
    '        if lookup: return lookup.fetch(plain)',
    'def ordinary(obj, label): return obj.get(label.strip())',
    'def local(action):',
    '    action = str',
    '    return action(1)',
    'def shadow(handler):',
    '    def nested(handler): return handler()',
    '    return [handler() for handler in []]',
    'def wrapped(fn): return (lambda fn: fn())(str)',
  ].join('\n')+'\n'
  const files={'workflow.py':source}
  const probe=(await captureWebOrRepoSource(url,fake(files),{query:'process'})).repoProbe
  validatePythonProbe(probe)
  const {entries}=probe.pythonIndex
  const uses=[{path:'handler',line:3,nested:false}]
  assert.deepEqual(entries.find(t=>t.name==='process').inputCalls,uses)
  assert.deepEqual(entries.find(t=>t.name==='Reader.read').inputCalls,[
    {path:'init/factory',line:5,nested:false},
    {path:'args/lookup',line:8,method:'fetch',nested:true},
  ])
  assert.equal(entries.filter(t=>t.inputCalls).length,2)
  assert.equal(entries.length,6)
  const entry=probe.pythonEntries.find(t=>t.name==='process')
  assert.equal(Object.hasOwn(entry,'inputCalls'),false)
  assert.deepEqual(entry,(await inspectPythonFiles(files)).find(t=>t.name==='process'))
  const {bins}=routeSources({materials:[],linkedProbes:[probe]})
  assert.deepEqual(bins.find(t=>t.command.python?.name==='process').inputCalls,uses)
  const bad=structuredClone(probe)
  const row=bad.pythonIndex.entries.find(t=>t.name==='process')
  for(const patch of [{line:0},{method:'getter()'},{path:'optional'},{path:'../handler'},{nested:'true'},{value:'raw'}]){
    row.inputCalls=[{...uses[0],...patch}]
    assert.throws(()=>validatePythonProbe(bad))
  }
  row.inputCalls=[uses[0],uses[0]]
  assert.throws(()=>validatePythonProbe(bad))
})

test('Python routing distinguishes required attribute reads from calls and retains the public command',async()=>{
  const {pythonInputUse}=await import('../commands/create/paper2plugin/python-entries.js')
  const {routeSources}=await import('../commands/create/paper2plugin/route-sources.js')
  const source=[
    'import argparse',
    'from pathlib import Path',
    'class Sink:',
    '    def __init__(self, name): self.name = name',
    'def report(sink: Sink, src: Path, record, extra=None):',
    '    if extra: return extra.title',
    '    return sink.name, sink.address, src.name, record.get("value")',
    'def main():',
    '    p = argparse.ArgumentParser()',
    '    p.add_argument("--name")',
    '    print(report(Sink(p.parse_args().name), Path("input"), {}))',
    'if __name__ == "__main__": main()',
  ].join('\n')+'\n'
  const probe=(await captureWebOrRepoSource(url,fake({'cli.py':source}),{query:'report'})).repoProbe
  validatePythonProbe(probe)
  const obs=[{path:'sink',line:7,attribute:'name',nested:false}]
  const {bins}=routeSources({materials:[],linkedProbes:[probe]})
  assert.deepEqual(bins.find(t=>t.command.python?.name==='report').inputCalls,obs)
  assert(bins.some(t=>t.command.python?.name===null && t.command.python.path==='cli.py'))
  assert.deepEqual(obs.map(pythonInputUse),['sink.name'])
  const {reviewPythonInputs}=await import('../commands/create/paper2plugin/python-entries.js')
  const entry=probe.pythonEntries.find(p=>p.name==='report')
  assert.deepEqual(await reviewPythonInputs(entry,source),{inputCalls:obs,sameFileScript:true})
  await assert.rejects(reviewPythonInputs(entry,source+'\n'),/source changed/)
  assert.equal(await reviewPythonInputs({...entry,description:'unrelated'},source),undefined)
  const row=probe.pythonIndex.entries.find(e=>e.name==='report')
  for(const patch of [{method:'send'},{attribute:'x()'},{attribute:'x.y'},{attribute:null},{attribute:''},{path:'extra'}]){
    row.inputCalls=[{...obs[0],...patch}]
    assert.throws(()=>validatePythonProbe(probe))
  }
})

test('Python attribute observations skip JSON, assignment, shadowed and optional inputs and favor direct evidence',async()=>{
  const {pythonInputUse}=await import('../commands/create/paper2plugin/python-entries.js')
  const uses=new Map()
  const source=[
    'def choose(x, y, z, cb):',
    '    if y: x.start()',
    '    title = x.title_id',
    '    key = y.code',
    '    if x: print(z.location)',
    '    return y.finish(), cb(), title',
    'def ordinary(data, obj, number, source, fallback=None):',
    '    obj = data',
    '    source.title = 1',
    '    return number.real, obj.path, data.get("key"), (fallback and fallback.value)',
    'def hidden(client):',
    '    def inner(client): return client.key',
    '    return [client.token for client in []]',
  ].join('\n')+'\n'
  const entries=await inspectPythonFiles({'view.py':source},'declarations',uses)
  assert.equal(uses.size,1)
  const input=uses.get(entries.find(e=>e.name==='choose'))
  assert.deepEqual(input.map(pythonInputUse),['x.start()','y.finish()','z.location','cb()'])
  assert.deepEqual(input.map(x=>[x.line,x.nested]),[[2,true],[6,false],[5,true],[6,false]])
})

test('Python ranking receives input observations even when a file cannot be frozen in this batch',async()=>{
  const source=Array.from({length:51},(_,i)=>'def invoke_'+i+'(worker): return worker.send()\n').join('')
  const seen=new Set()
  const result=await discoverPython(['app.py'],async()=>source,repo,'',{auto:true,snapshotBytes:0},async prompt=>{
    const {symbols}=JSON.parse(prompt.split('<repository>')[1].split('</repository>')[0])
    for(const s of symbols)if(s.inputCalls?.[0]?.method==='send')seen.add(s.name)
    return {ids:symbols.map(s=>s.id)}
  })
  assert.equal(seen.size,51)
  assert.equal(result.index.entries.filter(r=>r.inputCalls && !r.frozen).length,51)
})

test('the full index survives multiple project batches and exact names stay ambiguous across files', async()=>{
  const files=Object.fromEntries(Array.from({length:14},(_,i)=>['pkg/m'+i+'.py','def f'+i+'(): return 0\n']))
  files['pkg/z.py']=Array.from({length:80},(_,i)=>'def h'+i+'(): return 0\n').join('')+'def late_target(x): return x\n'
  const scan=async query=>(await captureWebOrRepoSource(url,fake(files),{query})).repoProbe
  const probe=await scan('late_target')
  assert.equal(probe.pythonScan.scannedFiles,15)
  assert.equal(probe.pythonScan.discovered,95)
  assert.equal(probe.pythonScan.frozen,95)
  assert.equal(probe.pythonIndex.entries.length,95)
  assert.equal(probe.pythonIndex.entries.filter(e=>e.frozen).length,95)
  validatePythonProbe(probe)
  const duplicate=structuredClone(probe)
  duplicate.pythonIndex.entries.push(duplicate.pythonIndex.entries[0])
  assert.throws(()=>validatePythonProbe(duplicate))
  const changed=structuredClone(probe)
  changed.pythonIndex.entries[0].sha256='0'.repeat(64)
  assert.throws(()=>validatePythonProbe(changed))
  const cmd=selectRepoCommand(probeCommands(probe),'late_target')
  assert.equal(cmd.python.path,'pkg/z.py')
  assert.equal(selectRepoCommand([cmd],'unknown_function'),undefined)
  files['pkg/zz.py']='def late_target(x): return 1\n'
  const ambiguous=probeCommands(await scan('late_target'))
  assert.equal(selectRepoCommand(ambiguous,'late_target'),undefined)
  assert.equal(selectRepoCommand(ambiguous,cmd.bin).python.path,'pkg/z.py')
})

test('all repository symbol batches are indexed and evaluated without file, symbol or model-batch quotas',async()=>{
  const paths=Array.from({length:258},(_,i)=>'pkg/file'+i+'.py')
  const source=Array.from({length:600},(_,i)=>'def public_'+i+'(): return '+i+'\n').join('')
  const read=async path=>path===paths.at(-1)?source:'def public_entry(): return 1\n'
  const assessed=new Set()
  const result=await discoverPython(paths,read,repo,'',{auto:true,snapshotBytes:0},async prompt=>{
    const {symbols}=JSON.parse(prompt.split('<repository>')[1].split('</repository>')[0])
    assert.ok(symbols.length<=48)
    for(const row of symbols)assessed.add(row.path+':'+row.name)
    return {ids:symbols.map(row=>row.id)}
  })
  assert.equal(assessed.size,857)
  assert.equal(result.scan.scannedFiles,258)
  assert.equal(result.scan.discovered,857)
  assert.equal(result.scan.modelBatches,Math.ceil(857/48))
  assert.equal(result.scan.failedBatches,0)
  assert.equal(result.index.entries.length,857)
  assert.ok(result.index.entries.every(row=>row.selected&&!row.frozen&&row.deferred==='source-budget'))
})

test('semantic shortlist isolates malformed model batches and bypasses model on exact hits',async()=>{
  const paths=Array.from({length:10},(_,i)=>'pkg/m'+i+'.py')
  const read=async p=>Array.from({length:6},(_,i)=>'def f'+i+'(): return 0\n').join('')
  let called=0
  const ranked=await discoverPython(paths,read,repo,'',{auto:true},async()=>{
    called++
    return called===1?{ids:[999]}:{ids:[11]}
  })
  assert.equal(called,2)
  assert.equal(ranked.scan.failedBatches,1)
  assert.equal(ranked.entries[0].path,paths[9])
  const exact=await discoverPython(paths,read,repo,'',{auto:true,query:'f3'},async()=>{called++})
  assert.equal(called,2)
  assert.equal(exact.entries[0].name,'f3')
})

test('large pinned Python modules use the project budget and are parsed in bounded batches',async()=>{
  const large='#'+'界'.repeat(360000)+'\n'
  const files={
    'first.py':large+'def first(): return 1\n',
    'second.py':large+'def second(): return 2\n',
  }
  const declarations=await inspectPythonFiles(files)
  assert.deepEqual(declarations.map(e=>e.name),['first','second'])
  const samples={'main.py':'import shared\ndef run(): return shared.compute()\n'}
  const entries=await inspectPythonFiles(samples)
  const tree=['main.py','shared.py'].map(path=>({type:'blob',mode:'100644',path}))
  const moduleText=large+'raise AssertionError("discovery must never import")\ndef compute(): return 3\n'
  const freeze=async text=>freezePythonProjects({tree},'',entries,samples,async p=>p==='shared.py'?text:undefined)
  const frozen=await freeze(moduleText)
  validatePythonProjects({pythonEntries:entries,samples},frozen)
  assert.deepEqual(frozen.projects['main.py'].missing,[])
  assert.equal(frozen.projects['main.py'].files.find(x=>x.path==='shared.py').sha256,
    createHash('sha256').update(moduleText).digest('hex'))
  const tooBig='#'+' '.repeat(2*1024*1024)
  await assert.rejects(inspectPythonFiles({'shared.py':tooBig}),/invalid Python source set/)
  assert.deepEqual((await freeze(tooBig.slice(1))).projects['main.py'].missing,['shared.py'])
})

test('independent Python entry points share only pinned reads, not their file or byte limits',async()=>{
  const samples={},files={}
  for (const [name,count] of [['aa',20],['bb',20],['cc',4],['dd',40]]) {
    const names=Array.from({length:count},(_,i)=>name+i)
    samples[name+'.py']='import shared, '+names.join(', ')+'\ndef example(): return 1\n'
    for (const mod of names) {
      // aa and bb each fit the 2 MiB limit but exceed it together. Only dd
      // should exhaust the byte budget. Fan out cc below the per-file import cap.
      if (name!=='cc') files[mod+'.py']='#'+' '.repeat(55000)+'\n'
      else {
        const parts=Array.from({length:128},(_,i)=>mod+'_part'+i)
        files[mod+'.py']='import '+parts.join(', ')+'\n'
        for (const part of parts) files[part+'.py']='# leaf\n'
      }
    }
  }
  files['shared.py']='raise AssertionError("source discovery must never import this file")\n'
  const entries=await inspectPythonFiles(samples)
  const tree=Object.keys({...samples,...files}).map(path=>({type:'blob',mode:'100644',path}))
  const seen=new Set()
  const frozen=await freezePythonProjects({tree},'',entries,samples,async path=>{
    assert(!seen.has(path))
    seen.add(path)
    return files[path]
  })
  validatePythonProjects({pythonEntries:entries,samples},frozen)
  for (const path of ['aa.py','bb.py']) {
    assert.equal(frozen.projects[path].files.length,22)
    assert.deepEqual(frozen.projects[path].missing,[])
  }
  assert.equal(frozen.projects['cc.py'].files.length,512)
  assert.equal(frozen.projects['cc.py'].missing.length,6)
  assert.equal(frozen.projects['dd.py'].files.length,40)
  assert.equal(frozen.projects['dd.py'].missing.length,2)
  assert.equal(seen.size,1+20+20+510+40)
})

test('static scan collects literal package requirements separately from project files and conditional imports',async()=>{
  const files={
    'pyproject.toml':'[project]\nname="sample"\ndependencies=["demo-lib>=2", "other"]\n',
    'requirements.txt':'late_opt==1.0\n--index-url https://example.invalid\n',
    'pkg/__init__.py':'',
    'pkg/task.py':'import json, demo_lib\nfrom .helper import noop\ndef main():\n    import late_opt\n    return noop()\n',
    'pkg/helper.py':'def noop(): return True\n'}
  const m=await captureWebOrRepoSource(url,fake(files))
  const p=m.repoProbe.pythonProjects.projects['pkg/task.py']
  assert.deepEqual(p.dependencies.map(d=>[d.module,d.scope,d.declaration?.requirement]),
    [['demo_lib','direct','demo-lib>=2'],['late_opt','conditional','late_opt==1.0']])
  assert.equal(p.files.length,3)
  parsePaperInput({materials:[m]})
  p.dependencies[0].declaration.requirement='https://invalid'
  assert.throws(()=>parsePaperInput({materials:[m]}),/invalid Python requirement/)
})

test('method scanner exposes public callable types and declines unresolved inheritance, properties and dynamic constructors',async()=>{
  const entries=await inspectPythonFiles({'plain.py':[
    'class Text:', '    def __init__(self, x): self.x=x','    def format(self, *, width=4): return self.x',
    '    @classmethod','    def name(cls): return cls.__name__', '    @staticmethod','    def echo(x): return x',
    '    @property','    def hidden(self): return 0','    async def wait(self): return 0',
    'class Child(Text):','    def child(self): return self.x',
    'class Variable:','    def __init__(self,*args): pass','    def dynamic(self): pass'].join('\n')})
  assert.deepEqual(entries.map(e=>[e.name,e.method.kind]),[['Text.format','instance'],['Text.name','class'],['Text.echo','static']])
  assert.equal(entries[0].method.constructorParameters[0].name,'x')
})

test('offline wheel lock and functional cases reject unpinned or ambiguous inputs',async t=>{
  const lock=join(temp(t),'wheels.lock')
  for (const row of ['a==2','a'.repeat(64)+'  ../file.whl','a'.repeat(64)+'  wheels/file.py',
    ('a'.repeat(64)+'  x.whl\n').repeat(2)]) {
    writeFileSync(lock,row)
    await assert.rejects(wheelLock(lock))
  }
  for (const cases of [[],[{input:{}}],[{input:{},expected:1},{input:{},expected:2}],[{input:[],expected:0}]])
    assert.throws(()=>parsePythonCases({schemaVersion:1,cases}))
})

test('a linked repository supports paper needs without adding its own tasks or shifting passage IDs',async t=>{
  const {assessTargets}=await import('../commands/create/paper2plugin/plan.ts')
  const {saveSettings}=await import('../commands/metaharness/settings.ts')
  const settings=temp(t)
  const vars={DSH_MED_METAHARNESS_HOME:settings,LOCAL_PAPER_MODEL:'synthetic',DSH_MED_USER_INVENTORY:join(settings,'catalog')}
  for (const [key,value] of Object.entries(vars)) {
    const before=process.env[key]
    process.env[key]=value
    t.after(()=>{if(before===undefined)delete process.env[key];else process.env[key]=before})
  }
  await saveSettings({schemaVersion:1,home:settings,runtime:settings,profile:'test-evidence',model:'deepseek-test',
    keyEnv:'LOCAL_PAPER_MODEL',baseUrl:'https://example.invalid/v1',maxTokens:16384,timeoutMs:5000},settings)
  const probe=(await captureWebOrRepoSource(url,fake({'items.py':'def count_rows(rows): return len(rows)\n'}))).repoProbe
  probe.readme='Auxiliary application. '.repeat(4500)
  const text='Count the rows of the supplied table. See '+repo
  const prompts=[]
  t.mock.method(globalThis,'fetch',async(_url,options)=>{
    const prompt=JSON.parse(options.body).messages[0].content
    prompts.push(prompt)
    const no={reuseRefs:[],newRefs:[],reason:'no verified match'}
    const result=prompt.includes('<repo_bins>') ? {typeAssessments:[
      {functionId:'count',cli:no,skill:no,mcp:no,'dsh-plugin':no}]} : {needs:[
      {id:'count',input:'table',operation:'count rows',output:'total rows',success:'row count',constraints:[],passageIds:[0]}]}
    return Response.json({usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2},
      choices:[{message:{content:JSON.stringify(result)},finish_reason:'stop'}]})
  })
  const input={deriveFromMaterials:true,offline:true,materials:[{text,source:'article.txt'}],linkedProbes:[probe]}
  const result=await assessTargets({query:'',feedback:[]},input)
  assert.equal(prompts.length,2)
  assert.doesNotMatch(prompts[0],/Auxiliary application|count_rows/)
  assert.match(prompts[1],/count_rows/)
  assert.equal(result.context.needs[0].evidence.sourceRef,'paper:1')
  assert.equal(result.numbered[0].quote,text)
  assert(result.numbered.slice(1).every((p,i)=>p.sourceRef==='repo:1' && p.passageId===i+1))
  const support=result.materialWindows.find(w=>w.sourceRef==='repo:1')
  assert(support.ranges.reduce((s,w)=>s+w.end-w.start,0)<=48000)
  assert.equal(result.context.bins[0].command.python.name,'count_rows')
})

test('a missing submodule requires the full import path, without executing wheel code',async t=>{
  const {matchingLocks,reviewedLocks}=await import('../commands/create/python-wheel-recovery.js')
  const dir=mkdtempSync(join(tmpdir(),'nested-wheels-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const make=spawnSync(pythonExecutable(),['-I','-S','-B','-c',[
    'import hashlib,pathlib,sys,zipfile',
    'for version,member in [("1","pkg/common.py"),("2","demo-2.data/purelib/pkg/common/extra.py")]:',
    '    base=pathlib.Path(sys.argv[1])/version',
    '    base.mkdir()',
    '    file=base/("demo-"+version+"-py3-none-any.whl")',
    '    with zipfile.ZipFile(file,"w") as z:',
    '        z.writestr("pkg/__init__.py","raise AssertionError()")',
    '        z.writestr(member,"raise AssertionError()")',
    '    (base/"wheel-digests").write_text(hashlib.sha256(file.read_bytes()).hexdigest()+"  "+file.name+"\\n")'
  ].join('\n'),dir],{encoding:'utf8'})
  assert.equal(make.status,0,make.stderr)
  const locks=await reviewedLocks(dir)
  assert.equal((await matchingLocks(locks,[],['pkg'],['pkg'],false)).matches.length,2)
  const {matches:found,excluded}=await matchingLocks(locks,[],['pkg','pkg.common.extra'],['pkg'],false)
  assert.equal(found.length,1)
  assert.equal(excluded.modules,1)
  assert.match(found[0].wheels[0].name,/^demo-2-/)
  assert.deepEqual((await matchingLocks(locks,[],['pkg'],['pkg','pkg.common.extra'],false)).matches,found)
  assert.deepEqual((await matchingLocks(locks,[],['pkg'],['pkg'],false,['pkg.common.extra'])).matches,found)
  // If the better group was already tried, a partial lock is still eligible.
  assert.equal((await matchingLocks(locks.filter(l=>l!==found[0]),[],['pkg'],['pkg.common.extra'],false)).matches.length,1)
  assert.deepEqual((await matchingLocks(locks,[],['pkg.other'],['pkg'],false)).matches,[])
})

test('a pinned registry download cannot follow redirects, change the host, release, digest or accept yanked files',async t=>{
  const {fetchLockedWheel}=await import('../commands/create/python-wheel-recovery.js')
  const stage=temp(t)
  const body=Buffer.from('wheel bytes')
  const sha256=createHash('sha256').update(body).digest('hex')
  const name='fixture_dep-1.0-py3-none-any.whl'
  const url='https://files.pythonhosted.org/packages/aa/bb/abcdef/'+name
  const file={filename:name,url,packagetype:'bdist_wheel',digests:{sha256},size:body.length,yanked:false}
  const request=async (metadata,payload=body)=>{
    const seen=[]
    const target=await fetchLockedWheel({name,sha256},stage,async (input,opts)=>{
      assert.equal(opts.redirect,'error')
      seen.push(input)
      if (seen.length===1) return Response.json({urls:metadata})
      return new Response(payload)
    })
    assert.deepEqual(seen,['https://pypi.org/pypi/fixture_dep/1.0/json',url])
    assert.equal(target,join(stage,name))
    assert.ok(existsSync(target))
  }
  for (const invalid of [{url:'https://example.org/packages/aa/bb/'+name},{url:url+'?redirect=1'},
    {yanked:true},{digests:{sha256:'0'.repeat(64)}},{filename:'other.whl'},{size:2**30}])
    await assert.rejects(request([{...file,...invalid}]),/mismatched/)
  await assert.rejects(request([file,file]),/mismatched/)
  await assert.rejects(request([file],Buffer.alloc(body.length)),/SHA-256 mismatch/)
  assert.equal(existsSync(join(stage,name)),false)
  await assert.rejects(fetchLockedWheel({name:'../'+name,sha256},stage,async()=>assert.fail()),/invalid pinned wheel/)
  await request([file])
})

test('a rejected wheel waits for the write stream to close and never removes an existing file',async t=>{
  const {downloadReviewedPythonArtifact}=await import('../core/installer/runtime/reviewed-python-wheels.js')
  const {default:fs}=await import('node:fs')
  const stage=temp(t),name='fixture.whl',target=join(stage,name)
  const artifact={filename:name,url:'https://example.invalid/'+name,bytes:4,
    integrity:'sha256:'+createHash('sha256').update('good').digest('hex')}
  const open=fs.open
  let opened=false
  // Delay the actual create so a digest failure can arrive before the descriptor.
  t.mock.method(fs,'open',function(path,flags,mode,callback){
    if (String(path)!==target) return Reflect.apply(open,this,arguments)
    setTimeout(()=>open(path,flags,mode,(err,fd)=>{
      if (!err) opened=true
      callback(err,fd)
    }),40)
  })
  await assert.rejects(downloadReviewedPythonArtifact(artifact,stage,async()=>new Response('oops')),/SHA-256 mismatch/)
  assert.equal(opened,true)
  assert.equal(existsSync(target),false)

  writeFileSync(target,'existing')
  let requests=0
  await assert.rejects(downloadReviewedPythonArtifact(artifact,stage,async()=>{
    requests++
    return new Response('good')
  }),{code:'EEXIST'})
  assert.equal(requests,1)
  assert.equal(fs.readFileSync(target,'utf8'),'existing')
  for (const filename of ['..','../fixture.whl','dir\\file.whl','c:fixture.whl','bad\0name'])
    await assert.rejects(downloadReviewedPythonArtifact({...artifact,filename},stage,async()=>assert.fail()),
      /Invalid reviewed Python artifact filename/)
})

test('a changed dependency proposal and a transient fault share ten rechecks, never ten per cause',async()=>{
  const {verifyWithRecovery}=await import('../commands/create/paper2plugin/admission-loop.js')
  const observed=[],changed=[],pauses=[]
  const result=await verifyWithRecovery(10,async n=>{
    observed.push(n)
    return n===2?'HTTP 503':'missing module'
  },v=>v,async ms=>{pauses.push(ms)},async v=>{changed.push(v);return true})
  assert.equal(result.actualRechecks,10)
  assert.equal(result.failures.length,11)
  assert.equal(observed.length,11)
  assert.equal(changed.length,9)
  assert.equal(pauses.length,1)
  const stopped=await verifyWithRecovery(10,async()=>1,()=> 'missing module',async()=>assert.fail(),async()=>false)
  assert.equal(stopped.actualRechecks,0)
})

test('pinned imports distinguish a src package, a src layout and an unambiguous namespace parent',async()=>{
  const samples={
    'src/tools/task.py':'from ..lib import transform\ndef run():return transform()\n',
    'plain/src/pkg/cli.py':'from pkg.core import fn\ndef call():return fn()\n',
    'scripts/tasks/main.py':'from helpers.convert import result\ndef run():return result()\n',
    'batch/tasks/call.py':'from tasks.shared import value\nfrom sibling import inc\ndef run():return inc(value)\n',
    'twin/run.py':'from same.where import check\ndef run():return check()\n',
    'jobs/inner/run.py':'from jobs.lib import go\ndef run():return go()\n',
  }
  const files={
    'src/__init__.py':'', 'src/tools/__init__.py':'','src/lib.py':'def transform():return 1\n',
    'plain/src/pkg/__init__.py':'','plain/src/pkg/core.py':'def fn():return 2\n',
    'scripts/helpers/convert.py':'def result():return 3\n',
    'batch/tasks/shared.py':'value=2\n','batch/tasks/sibling.py':'def inc(x):return x+1\n',
    'same/where.py':'def check():return 4\n','twin/same/where.py':'raise RuntimeError("wrong root")\n',
    'jobs/inner/__init__.py':'','jobs/lib.py':'def go():return 5\n',
  }
  const entries=await inspectPythonFiles(samples)
  const tree=Object.keys({...samples,...files}).map(path=>({type:'blob',mode:'100644',path}))
  const result=await freezePythonProjects({tree},'',entries,samples,async name=>files[name])
  validatePythonProjects({pythonEntries:entries,samples},result)
  const {projects}=result
  for (const path of Object.keys(samples)) assert.deepEqual(projects[path].missing,[],path)
  assert.equal(projects['src/tools/task.py'].root,'')
  assert.deepEqual(projects['src/tools/task.py'].files.map(f=>f.path),
    ['src/__init__.py','src/lib.py','src/tools/__init__.py','src/tools/task.py'])
  assert.equal(projects['plain/src/pkg/cli.py'].root,'plain/src')
  assert.equal(projects['scripts/tasks/main.py'].root,'scripts')
  assert.ok(projects['scripts/tasks/main.py'].files.some(f=>f.path==='scripts/helpers/convert.py'))
  assert.equal(projects['jobs/inner/run.py'].root,'')
  const mixed=projects['batch/tasks/call.py']
  assert.equal(mixed.root,'batch')
  assert.deepEqual(mixed.files.map(f=>f.path),['batch/tasks/call.py','batch/tasks/shared.py','batch/tasks/sibling.py'])
  assert.equal(mixed.dependencies,undefined)
  assert.equal(projects['twin/run.py'].root,'')
  assert.ok(!Object.hasOwn(result.sources,'twin/same/where.py'))
})

test('only a static in-tree import root can supply sibling code to a loose script',async()=>{
  const entry='scripts/go.py'
  const support={'lib/pkg/__init__.py':'','lib/pkg/core.py':'from pkg.util import n\n','lib/pkg/util.py':'n=1\n'}
  for (const [expr,expected] of [
    ['str(Path(__file__).resolve().parent.parent / "lib")',true],
    ['str(Path(__file__).parent.parent.parent / "lib")',false],
    ['str(Path(__file__).parent / "../lib")',false],
    ['str(Path(__file__).parent.parent / untrusted())',false],
    ['"/tmp/lib"',false],
  ]) {
    const samples={[entry]:'import sys\nfrom pathlib import Path\nsys.path.insert(0, '+expr+')\nfrom pkg.core import n\ndef run(): return n\n'}
    const entries=await inspectPythonFiles(samples)
    const tree=Object.keys({...samples,...support}).map(path=>({type:'blob',mode:'100644',path}))
    const frozen=await freezePythonProjects({tree},'',entries,samples,async key=>support[key])
    validatePythonProjects({pythonEntries:entries,samples},frozen)
    const project=frozen.projects[entry]
    assert.deepEqual(Object.keys(frozen.sources).sort(),expected?Object.keys(support).sort():[])
    assert.equal(Boolean(project.dependencies?.some(d=>d.module==='pkg')),!expected)
  }
})
