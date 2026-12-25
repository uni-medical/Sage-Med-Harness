// LOCKED: false
import test from 'node:test'
import assert from 'node:assert/strict'
import {checkFreshObservation,sameAdmission,freshClosure,verifyFreshPythonCases} from '../../docs/examples/metaharness/paper-inventory-proof.mjs'
import {snapshotDigest} from '../core/shared/snapshot-digest.js'
import {verifyCommandSource} from '../../docs/examples/metaharness/paper-resources.mjs'

const digest=i=>String(i).repeat(64)
function fixture(type) {
  const cli=type==='cli'
  const identity={paperNumber:7,entryId:type+':user/added/'+'a'.repeat(24),targetId:'test-entry',type,version:digest(1)}
  const proof={...identity,specSha256:digest(2),inputSha256:digest(3),receiptSha256:digest(4),reportSha256:digest(5),
    installed:true,activated:true,startup:cli?'passed':'not-applicable',
    ...(cli?{python:'3.12.1',lockSha256:digest(6)}:{checksSha256:digest(6),independent:true,integration:true})}
  const row={...identity,status:'formal',sourceSha256:digest('e'),reviewDigest:digest('b'),artifactVersion:digest('f'),
    installation:{receiptSha256:digest(7),reportSha256:digest(8),
      ...(cli?{pythonRuntime:'3.12.1-linux-x86_64',wheelLockSha256:digest(6)}:{checksSha256:digest(6)})},
    distribution:{sha256:digest(2)}}
  return {proof,row}
}
test('a pinned console command binds the executable, commit, wheel catalog and build evidence',()=>{
  const {row,proof}=fixture('cli')
  const revision='1'.repeat(40),bin='measure',manifest='pyproject.toml',sha256=digest(2)
  const repository='https://github.com/example/measure'
  const source='github:example/measure?bin='+bin+'#'+revision
  const paper={bin,repository,revision,reads:{[manifest]:sha256}}
  const receipt={entry:{install:{source}},materials:[{source:'paper.json',content:JSON.stringify(paper)}]}
  const reuse={kind:'github-command',sourceFiles:[{path:manifest,sha256}]}
  const spec={entry:{type:'cli',config:{source}},source:{repository,revision},reuse}
  assert.deepEqual(verifyCommandSource(spec,receipt),paper)
  for(const change of [{bin:'sibling'},{reads:{[manifest]:digest(3)}},{revision:'main'},{subdirectory:'nested'}]){
    const other={...receipt,materials:[{source:'paper.json',content:JSON.stringify({...paper,...change})}]}
    assert.throws(()=>verifyCommandSource(spec,other))
  }
  row.distribution.reuse=reuse
  Object.assign(row.installation,{revision,name:bin})
  delete row.installation.wheelLockSha256
  delete row.installation.pythonRuntime
  delete proof.lockSha256
  const filename='example-1.0-py3-none-any.whl'
  const url='https://files.pythonhosted.org/packages/11/22/'+'3'.repeat(60)+'/'+filename
  const wheelSources={schemaVersion:1,wheels:[{filename,bytes:123,sha256:digest('a'),url}]}
  const ledgers=[{path:'dsh-med-build-adaptation.json',sha256:digest('b')}]
  proof.commandBuild={revision,bin,manifest,sha256,receiptSha256:digest('c'),dependencyDigest:'sha256:'+digest(7),ledgers,wheelSources}
  assert.deepEqual(checkFreshObservation(row,proof).commandBuild,proof.commandBuild)
  for(const change of [{bin:'sibling'},{revision:'main'},{sha256:digest(8)},{receiptSha256:'wrong'},
    {ledgers:[...ledgers,...ledgers]},{ledgers:[{path:'../file',sha256:digest(1)}]},
    {wheelSources:{...wheelSources,wheels:[{...wheelSources.wheels[0],url:'file:///tmp/wheel'}]}}]){
    assert.throws(()=>checkFreshObservation(row,{...proof,commandBuild:{...proof.commandBuild,...change}}))
  }
})

test('fresh Python verification requires both startup and every original policy observation',()=>{
  const {row,proof}=fixture('cli')
  const policy={schemaVersion:1,cases:[{input:{x:3},expected:4},{input:{x:0},expected:null}]}
  const sha=snapshotDigest(policy)
  const cases=policy.cases.map(({input,expected})=>({inputSha256:snapshotDigest(input),expectedSha256:snapshotDigest(expected),
    actualSha256:snapshotDigest(expected),passed:true}))
  const result={sha256:sha,passed:true,cases}
  const report={pythonCheck:result,pythonPolicySha256:sha}
  const verify=(r,p=policy)=>verifyFreshPythonCases(p,sha,{...report,pythonCheck:r},r)
  assert.equal(verify(result),2)
  for (const patch of [{cases:cases.slice(0,1)},{cases:[...cases].reverse()},{passed:false},
    {cases:[{...cases[0],actualSha256:digest(0)},cases[1]]},{sha256:digest(1)}])
    assert.throws(()=>verify({...result,...patch}))
  assert.throws(()=>verify(result,{...policy,cases:[...policy.cases].reverse()}),/policy/)
  assert.throws(()=>verifyFreshPythonCases(policy,sha,report,undefined))
  const checked={...proof,checksSha256:sha,pythonCases:2}
  assert.throws(()=>checkFreshObservation(row,checked))
  row.installation.checksSha256=sha
  assert.equal(checkFreshObservation(row,checked).pythonCases,2)
  for(const patch of [{pythonCases:0},{pythonCases:17},{pythonCases:undefined},{startup:'failed'},
    {checksSha256:undefined},{lockSha256:digest(0)}])
    assert.throws(()=>checkFreshObservation(row,{...checked,...patch}))
})

test('fresh observations must be independent of admission and identical in scope',()=>{
  for(const type of ['cli','dsh-plugin','skill']){
    const {row,proof}=fixture(type)
    const result=checkFreshObservation(row,{...proof,installedPath:'private',other:'omitted'})
    assert(!('installedPath' in result||'other' in result))
    assert.equal(result.admissionReportSha256,row.installation.reportSha256)
    assert.equal(result.reportSha256,proof.reportSha256)
    assert.equal(result.admissionReceiptSha256,row.installation.receiptSha256)
    for(const change of [{reportSha256:digest(8)},{receiptSha256:digest(7)},{activated:false},{installed:1},
      {version:digest(0)},{specSha256:digest(9)},{paperNumber:8},{entryId:'new'},{targetId:'another'},
      {inputSha256:'unverified'},...(type==='cli'
        ?[{startup:'not-applicable'},{python:'3.11.1'},{lockSha256:undefined},{lockSha256:digest(0)}]
        :[{checksSha256:digest(0)},{independent:false},{integration:false},{startup:'failed'}])]){
      assert.throws(()=>checkFreshObservation(row,{...proof,...change}))
    }
    assert.throws(()=>checkFreshObservation({...row,status:'candidate'},proof))
  }
})
test('fresh Python model observations bind the same approved local resource identities',async()=>{
  const {snapshotDigest}=await import('../core/shared/snapshot-digest.ts')
  const {row,proof}=fixture('cli')
  const ref='EXAMPLE_MODEL_CACHE'
  const files=[{ref,name:'encoder/config.json',sha256:digest(4),bytes:128,type:'model'}]
  Object.assign(row.installation,{requiredEnvRefs:[ref],pythonGrantedRefs:[ref],pythonCacheFiles:files})
  const resourceSha256=snapshotDigest({granted:[ref],files})
  const checked=checkFreshObservation(row,{...proof,resourceSha256})
  assert.equal(checked.resourceSha256,resourceSha256)
  assert.throws(()=>checkFreshObservation(row,proof),/resource files changed/)
  assert.throws(()=>checkFreshObservation(row,{...proof,resourceSha256:digest(9)}),/resource files changed/)
  const other=structuredClone(row)
  other.installation.pythonCacheFiles[0].sha256=digest(2)
  assert(!sameAdmission(row,other))
})

test('a previous observation only covers an unchanged admission',()=>{
  const {row}=fixture('skill')
  assert(sameAdmission(row,structuredClone(row)))
  assert(!sameAdmission(row,undefined))
  for (const field of ['status','entryId','type','targetId','paperNumber','sourceSha256','reviewDigest','version','artifactVersion']){
    assert(!sameAdmission(row,{...row,[field]:'changed'}))
  }
  for(const field of ['receiptSha256','reportSha256','checksSha256','wheelLockSha256']){
    assert(!sameAdmission(row,{...row,installation:{...row.installation,[field]:digest(9)}}))
  }
  assert(!sameAdmission(row,{...row,distribution:{sha256:digest(0)}}))
})
test('a missing or cyclic prerequisite cannot be replaced with a previous installation',()=>{
  const claims=new Map([['a',{requires:['b']}],['b',{requires:['c']}],['c',{requires:[]}],['d',{requires:[]}]])
  const ids=new Set(['a','b','d'])
  assert.deepEqual(freshClosure(claims,ids),new Set(['d']))
  ids.add('c')
  assert.deepEqual(freshClosure(claims,ids),ids)
  claims.get('c').requires.push('a')
  assert.throws(()=>freshClosure(claims,ids),/cyclic/)
  claims.delete('c')
  assert.throws(()=>freshClosure(claims,ids),/unknown/)
})
