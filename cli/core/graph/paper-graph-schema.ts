// LOCKED: false
import assert from 'node:assert/strict'
import {checkStartupGroups, type StartupGroup} from '../../commands/create/paper2plugin/python-startup-groups.js'
import {pythonMetadataLimit,validImportOutputs,validStartupDirectories,validStartupLogs,validSourceLayout} from '../../commands/create/paper2plugin/python-project.js'
import {readFileSync} from 'node:fs'
import {Ajv2020} from 'ajv/dist/2020.js'
import {snapshotDigest} from '../shared/snapshot-digest.js'
import {readPythonCacheFiles,type PythonCacheFile} from '../../commands/create/python-grants.js'
import {readFunctionPrefix,type PythonFunctionPrefix} from '../../commands/create/paper2plugin/python-function-prefix.js'
import {readImportSelection,type PythonImportSelection} from '../../commands/create/paper2plugin/python-import-selection.js'

const schema=(name:string)=>JSON.parse(readFileSync(new URL('../../../docs/schemas/'+name+'.schema.json',import.meta.url),'utf8'))
const ajv=new Ajv2020({strictTypes:false,strictSchema:false,ownProperties:true,validateFormats:false})
for (const name of ['entry-index','capability-registry','interface-contracts']) ajv.addSchema(schema(name))
const validate=ajv.compile(schema('paper-graph'))
const validateInstall=ajv.compile(schema('paper-install'))

export function assertPaperInstall(value:unknown) {
  assert(validateInstall(value),'invalid paper installation: '+ajv.errorsText(validateInstall.errors))
  const {digest,...body}=value as Record<string,unknown>
  assert(snapshotDigest(body)===digest,'paper installation snapshot changed')
  const entries=body.entries as {entryId:string;type:string;config:{
    requiredEnvRefs:string[];pythonGrantedRefs?:string[];source:string
    pythonCacheFiles?:PythonCacheFile[]
    wheelLockSha256?:string;pythonPinChanges?:{declared:string;installed:string}[]
  }}[]
  const wheels=body.wheelLocks as Record<string,Record<string,string>>
  const ids=new Set<string>(),locks=new Set<string>()
  for (const entry of entries) {
    assert(entry.entryId.startsWith(entry.type+':') && !ids.has(entry.entryId),'duplicate or inconsistent installation identity')
    ids.add(entry.entryId)
    const {wheelLockSha256:lock,pythonPinChanges:changes}=entry.config
    const {pythonGrantedRefs:granted,requiredEnvRefs,source}=entry.config
    if (granted) assert(entry.type==='cli' && source.startsWith('user-cli:') &&
      granted.every((ref,i)=>requiredEnvRefs.includes(ref) && (!i || granted[i-1]!<ref)),
    'Python configuration must be covered by the installation requirements')
    if(entry.config.pythonCacheFiles!==undefined){
      assert(granted&&entry.type==='cli'&&entry.config.pythonCacheFiles.every(file=>granted.includes(file.ref)),
        'cache file requires a matching Python grant and unique name')
      readPythonCacheFiles(entry.config.pythonCacheFiles,granted)
    }
    if (lock) locks.add(lock)
    if (changes) {
      assert(entry.type==='cli' && lock && wheels[lock],'changed Python pin needs a CLI wheel lock')
      const normalize=(s:string)=>s.toLowerCase().replace(/[-_.]+/g,'-')
      const files=Object.keys(wheels[lock])
      const seen=new Set<string>()
      for (const {declared,installed} of changes) {
        const name=normalize(declared.split('==')[0]!.trim())
        const releases=files.filter(f=>normalize(f.split('-')[0]!)===name)
        assert(!seen.has(name) && releases.length===1 && releases[0]!.split('-')[1]===installed,
          'installed Python pin differs from wheel lock')
        seen.add(name)
      }
    }
  }
  const keys=Object.keys(wheels)
  assert(keys.length===locks.size && keys.every(k=>locks.has(k)),'missing or unreferenced paper wheel lock')
}

// Check the wire format and the content digest. Do not print source contents in errors.
export function assertPaperGraph(value:unknown) {
  assert(validate(value),'invalid paper graph: '+ajv.errorsText(validate.errors))
  const {digest,...body}=value as Record<string,unknown>
  for (const {pythonProject:project,componentType,pythonCheck,missingPythonModules,missingPythonDistribution,pythonStartupConfigRefs,pythonStartupAnyOf,pythonSourceReview,pythonStartupFile,pythonStartupCondition,runStatus} of body.nodes as Array<{
    pythonCheck?:import('../../commands/create/python-checks.js').PythonCheck; missingPythonModules?:string[];runStatus:string
    missingPythonDistribution?:string;pythonStartupConfigRefs?:string[];pythonStartupAnyOf?:true;pythonSourceReview?:true;pythonStartupFile?:string;pythonStartupCondition?:string
    pythonProject?:{entry:string;root:string;supportRoots?:string[];srcRoot?:string;startupDirectories?:string[];startupGroups?:StartupGroup[];startupLogDirectories?:string[];importArgumentReaders?:string[];importOutputDirectories?:string[];functionPrefix?:PythonFunctionPrefix;importSelection?:PythonImportSelection;files:{path:string}[]};componentType:string
  }>) {
    if (pythonStartupAnyOf) assert(pythonStartupConfigRefs?.length===2,'invalid paper graph: expected two alternative Python configuration names')
    const gap=missingPythonModules || missingPythonDistribution || pythonStartupConfigRefs || pythonSourceReview || pythonStartupFile || pythonStartupCondition
    if (pythonCheck || gap) assert(project && componentType==='cli','invalid paper graph: missing Python project')
    if (pythonCheck) assert(pythonCheck.passed===pythonCheck.cases.every(c=>c.passed) &&
      pythonCheck.cases.every(c=>!c.passed || c.actualSha256===c.expectedSha256),
      'invalid paper graph: inconsistent Python verification')
    if (runStatus==='formal') assert(!gap && pythonCheck?.passed!==false,'invalid paper graph: unverified Python entry')
    if (!project) continue
    if(project.importSelection!==undefined)readImportSelection(project.importSelection,project)
    if(project.functionPrefix){
      readFunctionPrefix(project.functionPrefix)
      if(project.functionPrefix.importLine&&runStatus==='formal')assert(pythonCheck?.passed,
        'invalid paper graph: isolated imports and function require Python cases')
      assert(project.files.length===1&&project.files[0]!.path===project.entry&&
        !project.importArgumentReaders&&!project.importOutputDirectories&&!project.startupDirectories&&!project.startupLogDirectories,
        'invalid paper graph: inconsistent standalone Python function')
    }
    const paths=new Set(project.files.map(f=>f.path))
    const dataFiles=project.files.filter(f=>!f.path.endsWith('.py'))
    assert(dataFiles.length<=8 && dataFiles.every(f=>pythonMetadataLimit(f.path)),
      'invalid paper graph: Python label table or version file')
    if (project.importArgumentReaders) assert(project.importArgumentReaders.every((file,i)=>
      paths.has(file) && file.endsWith('.py') && (!i || project.importArgumentReaders![i-1]!<file)),
      'invalid paper graph: Python argument readers')
    if (project.importOutputDirectories) assert(validImportOutputs(project.importOutputDirectories),
      'invalid paper graph: Python import output directories')
    if (project.startupLogDirectories) assert(validStartupLogs(project.files,project.startupLogDirectories,project.startupDirectories),
      'invalid paper graph: Python logging directories')
    checkStartupGroups(project)
    if (project.startupDirectories) assert(validStartupDirectories(project.files,project.startupDirectories,project.startupLogDirectories,project.startupGroups),
      'invalid paper graph: Python startup directories')
    if (pythonStartupFile) assert(!pythonStartupFile.split('/').some(part=>!part || /^\.+$/.test(part)) &&
      // A bare filename can be relative to the empty invocation directory.
      // A path must still point to a sibling of a reviewed source module.
      (!pythonStartupFile.includes('/') ||
        project.files.some(f=>f.path.slice(0,f.path.lastIndexOf('/')+1)===pythonStartupFile.slice(0,pythonStartupFile.lastIndexOf('/')+1))),
      'invalid paper graph: unrelated startup file')
    assert(validSourceLayout(project),'invalid paper graph: Python src import root')
    const {root,supportRoots=[]}=project
    const outside=project.files.filter(f=>root && !f.path.startsWith(root+'/'))
    assert((!root || project.entry.startsWith(root+'/')) &&
      outside.every(f=>supportRoots.some(dir=>f.path.startsWith(dir+'/'))) &&
      supportRoots.every(dir=>outside.some(f=>f.path.startsWith(dir+'/'))),'invalid paper graph: Python import root')
    assert(componentType==='cli' && paths.has(project.entry) && paths.size===project.files.length,
      'invalid paper graph: Python sources do not match the entry')
  }
  assert(snapshotDigest(body)===digest,'graph snapshot changed')
}
