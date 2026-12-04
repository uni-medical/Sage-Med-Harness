import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {basename, dirname, join} from 'node:path'
import {activateCli,planIsolatedCliRuntime} from '../src/install/cli.ts'
import {componentHome} from '../integrations/shusheng-qingnang/lib/creator/skill-imports.js'
import {snapshotCli, supportsDirectCliPlan, verifyCliArtifacts} from '../integrations/shusheng-qingnang/lib/creator/cli-imports.js'

const scratch = await mkdtemp(join(tmpdir(),'sm-argv-'))
const profileVar = process.platform === 'win32' ? 'USERPROFILE' : 'HOME'
const priorHome = process.env[profileVar]
process.env[profileVar] = scratch
const put = async (file,content) => {await mkdir(dirname(file),{recursive:true});await writeFile(file,content)}
const json = (file,value) => put(file,JSON.stringify(value))
try {
  const root = join(scratch,'studio'), id = 'cli:example/fixture', installationId='cli-'+'e'.repeat(24)
  const home=componentHome(root,id), provider=join(home,'dsh-med','providers','cli','fixture')
  assert(home.startsWith(scratch),'Fixture home must belong to this test')
  const packageName='example-cli', version='1.2.3', bin='example', packageDir=join(provider,'node_modules',packageName)
  const script='console.log(JSON.stringify(process.argv.slice(2)))'
  const integrity='sha512-'+createHash('sha512').update('synthetic package').digest('base64')
  const packageShim=join(provider,'bin',bin+(process.platform==='win32'?'.cmd':''))
  const entry=join(packageDir,'main.cjs'), receiptFile=join(home,'dsh-med','receipts',installationId+'.json')
  const plan={type:'cli',requestedSource:'example',resolvedSource:'npm:example-cli@1.2.3?bin=example',verification:'catalog-reviewed',requiresAllowUnreviewed:false,
    details:{packageName,version,bin,binEntrypoint:'main.cjs',integrity,providerKind:'npm',providerPath:provider,providerId:'fixture'},warnings:[]}
  const outcome={status:'installed',installationId,installedPath:packageShim,plan}
  const receipt=()=>json(receiptFile,{schemaVersion:2,installationId,installedPath:packageShim,plan})
  const options={dshHome:home,configureUserPath:false}
  if (process.versions.electron) {
    const keys=['PATH','ProgramFiles','ProgramFiles(x86)']
    const original=keys.map(key=>process.env[key])
    try {
      for (const key of keys) process.env[key]=scratch
      const missing=structuredClone(plan)
      await planIsolatedCliRuntime(missing,options)
      assert.equal(missing.installability,'configure')
      assert.equal(missing.details.runtimeExecutablePresent,false)
      assert(!missing.details.directNodeExecutable)
    } finally {
      keys.forEach((key,i)=>{if(original[i]===undefined)delete process.env[key];else process.env[key]=original[i]})
    }
  }
  await planIsolatedCliRuntime(plan,options)
  assert.equal(plan.details.runtimeExecutablePresent,true)
  await json(join(home,'.qingnang-component-home.json'),{schemaVersion:1,kind:'qingnang-creator-cli',creatorRoot:root,entryId:id})
  await json(join(provider,'dsh-med-receipt.json'),{schemaVersion:1,kind:'npm-cli',packageName,version,bin,integrity,treeIntegrity:'sha256:'+'d'.repeat(64)})
  await json(join(provider,'package-lock.json'),{packages:{['node_modules/'+packageName]:{version,integrity}}})
  await json(join(packageDir,'package.json'),{name:packageName,version,bin:{[bin]:'./main.cjs'}})
  await put(entry,script)
  await put(packageShim,'ordinary CLI activation wrapper')
  assert(supportsDirectCliPlan(plan))
  assert(!supportsDirectCliPlan({...plan,details:{...plan.details,binEntrypoint:'bin/script.cmd'}}))
  assert(!supportsDirectCliPlan({...plan,details:{...plan.details,integrity:'unlocked'}}))
  await activateCli(plan,packageShim,options,receipt)
  const observed=await snapshotCli(root,id,outcome)
  assert.match(observed.publicTool,/^cli_example_[0-9a-f]{12}$/)
  assert.equal(basename(observed.invocation.command),process.platform==='win32'?'node.exe':'node')
  assert.deepEqual(observed.invocation.args,[entry])
  assert.equal(observed.invocation.command,plan.details.directNodeExecutable)
  if (process.versions.electron) assert.notEqual(observed.invocation.command,process.execPath)
  assert.deepEqual(JSON.parse(execFileSync(observed.invocation.command,[...observed.invocation.args,'a & b','4.5'],{shell:false,encoding:'utf8'})),['a & b','4.5'])
  await verifyCliArtifacts(root,[observed])
  const direct=plan.details.cliInvocation
  delete plan.details.cliInvocation
  await receipt()
  await assert.rejects(snapshotCli(root,id,outcome),/prepare again/)
  plan.details.cliInvocation={...direct,args:['-e',entry]}
  await receipt()
  await assert.rejects(snapshotCli(root,id,outcome),/Direct CLI launch proof/)
  plan.details.cliInvocation=direct
  await receipt()
  await put(entry,script+'\n// changed locally')
  await assert.rejects(snapshotCli(root,id,outcome),/CLI file changed/)
  await assert.rejects(verifyCliArtifacts(root,[observed]),/CLI dependency changed/)
  console.log('Passed ('+(process.versions.electron?'Electron, including absent standalone Node':'Node')+'): isolated npm CLI installer → verified direct argv → synthetic process, argument fidelity, legacy receipt, unsupported recipe, modified entry.')
} finally {
  if (priorHome === undefined) delete process.env[profileVar]
  else process.env[profileVar]=priorHome
  await rm(scratch,{recursive:true,force:true})
}
