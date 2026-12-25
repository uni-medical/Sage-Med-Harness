// LOCKED: false
import assert from 'node:assert/strict'
import {isDeepStrictEqual} from 'node:util'
import {isAbsolute, join} from 'node:path'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {assertIntakePath,readIntakeFile} from '../../core/shared/fs-lock.js'
import {snapshotDigest} from '../../core/shared/snapshot-digest.js'
import {pythonDiagnostic,pythonProbeEnvironment,runPythonProbe,type ProbeHost,type PythonGrant} from './python-grants.js'
import {object,parseUnambiguousJson} from '../metaharness/manifest.js'
import {missingPythonModule,missingPythonDistribution,pythonImportFailure,pythonStartupConfigRefs,alternativePythonRefs,type ImportFailure} from './generated-python-install.js'
import {atomicWrite} from '../metaharness/store.js'
import type {UserEntry} from '../../core/catalog/user-inventory.js'

export interface PythonCheck {
  sha256:string
  passed:boolean
  cases:{inputSha256:string;expectedSha256:string;actualSha256?:string;passed:boolean}[]
}

export function parsePythonCases(data:unknown) {
  const raw=object(data,['schemaVersion','cases'])
  assert(raw.schemaVersion===1 && Array.isArray(raw.cases) && raw.cases.length>=1 && raw.cases.length<=16,
    'expected Python checks with schemaVersion 1 and 1–16 cases')
  const seen=new Set<string>()
  return raw.cases.map(item=>{
    const r=object(item,['input','expected'])
    const input=object(r.input)
    const id=snapshotDigest(input)
    assert(Object.hasOwn(r,'expected') && !seen.has(id) && Buffer.byteLength(JSON.stringify(input))<=16384,
      'expected distinct bounded Python case inputs with explicit expected values')
    seen.add(id)
    return {input,expected:r.expected}
  })
}

// Version-bound, declarative cases only. A later verify without --checks must
// replay the original cases. No executable test module is loaded for Python.
export async function pythonCases(parent:string,row:UserEntry,content?:Buffer) {
  const file=join(parent,'python-cases-'+row.version+'.json')
  const existing=await readIntakeFile(file,true,256*1024)
  if (!content && !existing) return
  if (content) {
    assert(content.length<=192*1024,'Python cases exceed 192 KiB')
    for (const [k,v] of Object.entries(process.env)) if (/(?:KEY|TOKEN|SECRET|PASSWORD)$/.test(k) && v && v.length>=8)
      assert(!content.includes(v),'test inputs cannot contain credentials')
  }
  const data=content ? parseUnambiguousJson(content.toString('utf8')) : object(parseUnambiguousJson(existing!.toString('utf8')))
  const policy=content ? {version:row.version,data,sha256:snapshotDigest(data)} : object(data,['version','data','sha256'])
  assert(policy.version===row.version && policy.sha256===snapshotDigest(policy.data),'Python cases changed')
  const cases=parsePythonCases(policy.data)
  if (content) await atomicWrite(file,JSON.stringify(policy)+'\n')
  return {cases,sha256:policy.sha256 as string}
}

export async function checkPythonCases(policy:NonNullable<Awaited<ReturnType<typeof pythonCases>>>,shim:string|undefined,grant?:PythonGrant,adapter?:string,host?:ProbeHost) {
  assert(shim && isAbsolute(shim),'missing verified CLI command')
  await assertIntakePath(shim)
  let missingModule:string|undefined,missingDistribution:string|undefined,failedImport:ImportFailure|undefined
  let configRefs:string[]=[],configAnyOf=false
  const observations:PythonCheck['cases']=[]
  const env=pythonProbeEnvironment(grant)
  for (const {input,expected} of policy.cases) {
    const observation:PythonCheck['cases'][number]={inputSha256:snapshotDigest(input),expectedSha256:snapshotDigest(expected),passed:false}
    const cwd=await mkdtemp(join(tmpdir(),'paper-python-check-'))
    try {
      const r=await runPythonProbe([shim,'--json',JSON.stringify(input)],adapter,{cwd,env,timeoutMs:15000,maxOutputBytes:512*1024},host,grant)
      if (r.exitCode!==0) {
        const stderr=pythonDiagnostic(r.stderr,grant)
        missingModule=missingPythonModule(stderr)
        missingDistribution=missingPythonDistribution(stderr)
        failedImport=pythonImportFailure(stderr)
        configRefs=pythonStartupConfigRefs(stderr)
        configAnyOf=alternativePythonRefs(stderr,configRefs)
      }
      else {
        const output=object(parseUnambiguousJson(pythonDiagnostic(r.stdout,grant)),['result'])
        if (Object.hasOwn(output,'result')) {
          observation.actualSha256=snapshotDigest(output.result)
          observation.passed=isDeepStrictEqual(output.result,expected)
        }
      }
    } catch { /* launch error, timeout or invalid JSON is a failed case */ }
    finally {await rm(cwd,{recursive:true,force:true})}
    observations.push(observation)
    if (!observation.passed) break
  }
  return {missingModule,missingDistribution,failedImport,configRefs,configAnyOf,sha256:policy.sha256,passed:observations.every(c=>c.passed),cases:observations}
}
