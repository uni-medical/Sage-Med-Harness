import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdtemp, mkdir, readFile, realpath, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {pathToFileURL} from 'node:url'
import {registerBoundClis} from '../../integrations/shusheng-qingnang/lib/creator/cli-runtime.js'

const sha = data => createHash('sha256').update(data).digest('hex')

async function fixture(t, {node, content = 'synthetic entry'} = {}) {
  const temp = await realpath(tmpdir())
  const root = await mkdtemp(join(temp, 'sagemed-bound-cli-'))
  t.after(async () => {
    assert.equal(await realpath(root), root)
    assert.ok(resolve(root).startsWith(join(temp, 'sagemed-bound-cli-')))
    await rm(root, {recursive:true,force:true})
  })
  const cwd = join(root,'task')
  await mkdir(cwd)
  const interpreter = node || join(root, process.platform === 'win32' ? 'node.exe' : 'node')
  if (!node) await writeFile(interpreter,'synthetic runtime')
  const entry = join(root, 'fixture.mjs')
  await writeFile(entry, content)
  const entryId = 'cli:local/research-fixture'
  const binding = {entryId, commandName:'fixture', publicTool:'cli_fixture_' + sha(entryId).slice(0,12),
    runtimeExecutable:{path:interpreter,sha256:sha(await readFile(interpreter))},
    invocation:{command:interpreter,args:[entry]}, artifacts:[{path:entry,sha256:sha(content)}]}
  let tool
  const state = {cwd, mode:'workspace-write', authorized:true, grants:0, confine:[], spawns:[], terminated:0,
    out:'sample', err:'', exitCode:0, signal:null, truncated:false, environment:{UNRELATED_CREDENTIAL:'synthetic'}}
  const ctx = {
    tools:{register:definition => {tool = definition; return () => {tool = undefined}}},
    workingDirectory:{ensure:() => state.cwd},
    fs:{resolve:path => path, processPath:path => path},
    sandboxPolicy:{resolve:() => ({mode:state.mode,workspaceRoot:root,additionalWritableRoots:[temp]})},
    get:name => name === 'medicalCliPolicy' ? {beforeDispatch:() => {state.grants++; return {allowed:state.authorized}}} : undefined,
    sandbox:{confine:async (argv,policy) => {state.confine.push({argv,policy});return {argv:['confine','--',...argv],enforcement:'partial'}}},
    subprocess:{spawn:spec => {
      state.spawns.push(spec)
      const read = (text,lossy=false,spillPath) => ({readFrom:() => ({text,lossy,spillPath})})
      return {done:Promise.resolve({exitCode:state.exitCode,signal:state.signal}),
        collected:{stdout:read(state.out,state.truncated,state.spillPath),stderr:read(state.err)},
        terminate:() => {state.terminated++}, waitForExit:async () => true}
    }},
  }
  const exec = {agent:{session:{id:'test-session'}},callId:'test-call',signal:new AbortController().signal}
  const dispose = registerBoundClis(ctx,[binding],() => state.environment)
  return {ctx, state, binding, exec, root, entry, call:(input, callExec=exec) => tool.execute(input,callExec), dispose}
}

test('only the verified process and literal argument array reach the native task sandbox', async t => {
  const {state,binding,call} = await fixture(t)
  state.mode = 'danger-full-access'
  state.environment = {NODE_OPTIONS:'ignored',UNRELATED_CREDENTIAL:'synthetic',HTTP_PROXY:'http://127.0.0.1:8080'}
  const argv = ['search','a b','x;y','$(whoami)','--limit','2']
  const result = await call({argv})
  assert.equal(result.ok,true)
  assert.equal(result.stdout,'sample')
  assert.deepEqual(state.confine[0].argv,[binding.invocation.command,...binding.invocation.args,...argv])
  assert.deepEqual(state.spawns[0].argv,['confine','--',...state.confine[0].argv])
  assert.deepEqual(state.confine[0].policy,{mode:'read-only',workspaceRoot:state.cwd,sessionId:'test-session'})
  assert.equal(state.spawns[0].env.UNRELATED_CREDENTIAL,undefined)
  assert.equal(state.spawns[0].env.NODE_OPTIONS,undefined)
  assert.equal(state.spawns[0].env.HTTP_PROXY,'http://127.0.0.1:8080')
  assert.equal(state.terminated,1)
  for (const input of [{argv:'search'}, {argv:['x\0']}, {argv:['a'],cwd:'/'}, {argv:[1]}, {argv:[],workspaceAccess:'danger-full-access'}]) await assert.rejects(call(input),{code:'CLI_INVALID_ARGUMENTS'})
  assert.equal(state.spawns.length,1)
  assert.equal((await call({argv,workspaceAccess:'write'})).sandbox.mode,'workspace-write')
})

test('denied dispatch, unverified wrapper, unavailable policy, escaping task and changed binding fail closed', async t => {
  const {ctx,state,entry,call} = await fixture(t)
  state.authorized=false
  await assert.rejects(call({argv:[]}),{code:'CLI_AUTHORIZATION_REQUIRED'})
  state.authorized=true
  const cwd = state.cwd
  state.cwd = await realpath(tmpdir())
  await assert.rejects(call({argv:[]}),{code:'CLI_TASK_OUTSIDE_WORKSPACE'})
  state.cwd = cwd
  state.mode='unexpected'
  await assert.rejects(call({argv:[]}),{code:'CLI_POLICY_UNAVAILABLE'})
  state.mode='read-only'
  const confine = ctx.sandbox.confine
  ctx.sandbox.confine = argv => ({argv,enforcement:'full'})
  await assert.rejects(call({argv:[]}),{code:'CLI_CONFINEMENT_UNAVAILABLE'})
  ctx.sandbox.confine = confine
  state.environment = {HTTPS_PROXY:'http://fixture:dummy@localhost'}
  await assert.rejects(call({argv:[]}),{code:'CLI_PROXY_CONFIGURATION_UNSUPPORTED'})
  state.environment = {}
  assert.equal((await call({argv:[]})).sandbox.mode,'read-only')
  await assert.rejects(call({argv:[],workspaceAccess:'write'}),{code:'CLI_WORKSPACE_READ_ONLY'})
  await writeFile(entry,'mutated payload')
  await assert.rejects(call({argv:[]}),{code:'CLI_BINDING_CHANGED'})
  assert.equal(state.spawns.length,1)
})

test('nonzero, lost output, signal, cancellation and uncertain cleanup stay visible', async t => {
  const {ctx,state,exec,call} = await fixture(t)
  state.exitCode=2
  state.err='bad input'
  assert.equal((await call({argv:[]})).ok,false)
  state.exitCode=0
  state.truncated=true
  const partial = await call({argv:[]})
  assert.equal(partial.stdoutTruncated,true)
  assert.equal(partial.ok,false)
  state.truncated=false
  state.exitCode=null
  state.signal='SIGKILL'
  assert.equal((await call({argv:[]})).ok,false)
  await assert.rejects(call({argv:[]},{...exec,signal:AbortSignal.abort()}),{name:'AbortError'})
  const nativeSpawn=ctx.subprocess.spawn
  ctx.subprocess.spawn = spec => ({...nativeSpawn(spec), waitForExit:async () => false})
  await assert.rejects(call({argv:[]}),{code:'CLI_CLEANUP_UNCONFIRMED'})
  assert.equal(state.spawns.length,4)
})

test('a spill file path does not turn truncated output into verified success',async t=>{
  const {state,call}=await fixture(t)
  state.truncated=true
  state.spillPath=join(state.cwd,'spill.log')
  const spilled=await call({argv:[]})
  assert.equal(spilled.ok,false)
  assert.equal(spilled.stdoutTruncated,true)
  assert.equal(spilled.spillPath,state.spillPath)
})

test('a clean exit with no stdout leaves the CLI result unverified', async t => {
  const {state,call} = await fixture(t)
  state.out = ' \r\n'
  state.err = 'Fixture process started'
  const query = await call({argv:['search','fixture']})
  assert.equal(query.exitCode,0)
  assert.equal(query.ok,null)
  assert.equal(query.outputStatus,'not-returned')
  const write = await call({argv:['export'],workspaceAccess:'write'})
  assert.equal(write.ok,null)
  assert.equal(write.sandbox.mode,'workspace-write')
  state.out = JSON.stringify({jsonrpc:'2.0',id:1,result:{protocolVersion:'2024-11-05',serverInfo:{name:'unknown-fixture'}}})
  const protocol = await call({argv:['search','fixture']})
  assert.equal(protocol.ok,null)
  assert.equal(protocol.outputStatus,'protocol-output')
  state.out = 'Article: Integrating MCP servers with command-line tools'
  assert.equal((await call({argv:['search','fixture']})).ok,true)
  state.out = '{"error":"Required dependency unavailable"}'
  const error = await call({argv:['search','fixture']})
  assert.equal(error.ok,false)
  assert.equal(error.outputStatus,'reported-error')
  state.out = '{"estimatedError":0.01,"result":0,"ok":true}'
  assert.equal((await call({argv:['search','fixture']})).ok,true)
})

// Opt in against a specific installed DSH Host. Uses synthetic local JS only.
test('native DSH sandbox and subprocess execute the literal argv and prevent outside writes', {skip:!process.env.SAGEMED_TEST_DSH_PACKAGES}, async t => {
  const base = process.env.SAGEMED_TEST_DSH_PACKAGES
  const native = pkg => import(pathToFileURL(join(base,pkg,'lib','index.js')).href)
  const {Context} = await native('cordis')
  const harness = new Context()
  t.after(() => harness.fiber.dispose())
  await harness.plugin((await native('dsh-subprocess-local')).default)
  await harness.plugin((await native('dsh-sandbox-local')).default,{runnerCommand:[],runnerFailureSignatures:[],probeTimeoutMs:5000})
  const f = await fixture(t,{node:await realpath(process.env.SAGEMED_TEST_CLI_NODE ?? process.execPath),
    content:`import {writeFileSync} from 'node:fs'
    if (process.argv[2] === 'write') writeFileSync(process.argv[3], 'fixture')
    else if (process.argv[2] === 'wait') { writeFileSync('started','running'); setInterval(()=>{},1000) }
    else if (process.argv[2] === 'long-output') process.stdout.write('x'.repeat(100000))
    else console.log(JSON.stringify(process.argv.slice(2)))`})
  f.ctx.subprocess = harness.subprocess
  f.ctx.sandbox = harness.sandbox
  const {scrubbedParentEnv} = await native('dsh-subprocess')
  f.state.environment = scrubbedParentEnv()
  const argv = ['two words','x;y','--limit','2']
  const ran = await f.call({argv})
  assert.equal(ran.ok,true,ran.stderr)
  assert.equal(ran.sandbox.mode,'read-only')
  assert.deepEqual(JSON.parse(ran.stdout),argv)
  const inside = join(f.state.cwd,'explicit-output.txt')
  const readonly = await f.call({argv:['write',inside]})
  assert.equal(readonly.ok,false)
  await assert.rejects(readFile(inside),{code:'ENOENT'})
  const wrote = await f.call({argv:['write',inside],workspaceAccess:'write'})
  assert.equal(wrote.exitCode,0,wrote.stderr)
  assert.equal(wrote.ok,null)
  assert.equal(await readFile(inside,'utf8'),'fixture')
  const outside = join(f.root,'must-not-exist.txt')
  const denied = await f.call({argv:['write',outside],workspaceAccess:'write'})
  assert.equal(denied.ok,false)
  await assert.rejects(readFile(outside),{code:'ENOENT'})
  const limited = await f.call({argv:['long-output']})
  assert.equal(limited.stdoutTruncated,true)
  assert.equal(limited.ok,false)
  assert.ok(limited.stdout.length <= 65536)
  const controller = new AbortController()
  const rejected = assert.rejects(f.call({argv:['wait'],workspaceAccess:'write'},{...f.exec,signal:controller.signal}),{name:'AbortError'})
  try {
    let ready = false
    for (let i = 0; i < 100 && !ready; i++) {
      ready = await readFile(join(f.state.cwd,'started'),'utf8').then(data => data === 'running', () => false)
      if (!ready) await delay(50)
    }
    assert.ok(ready,'native CLI reached its task workspace before cancellation')
  } finally {
    controller.abort()
    await rejected
  }
})
