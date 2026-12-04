import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import {syncBuiltinESMExports} from 'node:module'
import {dirname,isAbsolute,resolve} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'

const entry=fileURLToPath(import.meta.url)
export const ecosystemCliArgs=(cli,args,electron=process.versions.electron!==undefined)=>electron?[entry,cli,...args]:[cli,...args]

/** The upstream provider environment intentionally omits application controls.
 * Restore Node mode solely for its invocation of this exact Harness JS entry.
 * Python/providers keep the upstream environment and authorization unchanged. */
export function nodeModeSpawn(spawn,{execPath=process.execPath,harnessEntry,npmEntry,electron=process.versions.electron!==undefined}={}) {
  return function(file,args,options) {
    if(electron&&file===execPath&&Array.isArray(args)&&args[0]&&[harnessEntry,npmEntry].includes(args[0])) {
      return spawn(file,args,{...options,env:{...(options?.env??process.env),ELECTRON_RUN_AS_NODE:'1'},windowsHide:true})
    }
    return spawn(...arguments)
  }
}

if(process.argv[1]&&resolve(process.argv[1])===entry) {
  const [cli,...args]=process.argv.slice(2)
  assert(isAbsolute(cli)&&/[\\/]dist[\\/]dsh-med\.js$/.test(cli),'Expected the original DSH-Med JavaScript entry')
  let npmEntry
  if(process.platform==='win32'&&process.argv.slice(3,5).includes('install')){
    try {npmEntry=(await import(pathToFileURL(resolve(dirname(cli),'shared/process.js')))).resolveNpmCli()}
    catch {} // The native installer reports missing npm when the selected recipe actually needs it.
  }
  childProcess.spawn=nodeModeSpawn(childProcess.spawn,{harnessEntry:process.env.DSH_FORGE_DSH_ENTRY,npmEntry})
  syncBuiltinESMExports()
  process.argv=[process.execPath,cli,...args]
  await import(pathToFileURL(cli))
}
