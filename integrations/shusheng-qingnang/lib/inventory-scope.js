/** Explicit inventory paths for one caller. Never change the Host's env. */
import {lstat} from 'node:fs/promises'
import {dirname,join,resolve} from 'node:path'
import assert from 'node:assert/strict'

export function inventoryScope(userRoot) {
  const user=resolve(userRoot)
  return {user,formal:join(dirname(user),'formal-inventory'),policy:join(user,'edits.json')}
}

export async function assertInventoryPaths(scope) {
  for(const target of [scope.user,scope.formal,scope.policy]) {
    let current=resolve(target)
    while(true){
      const info=await lstat(current).catch(error=>{if(error.code!=='ENOENT')throw error})
      assert(!info?.isSymbolicLink(),'Inventory paths cannot use symlinks or junctions')
      const parent=dirname(current);if(parent===current)break;current=parent
    }
  }
}

export function inventoryEnvironment(scope,source=process.env) {
  const env={...source}
  for(const key of Object.keys(env))if(['DSH_MED_USER_INVENTORY','DSH_MED_FORMAL_INVENTORY','DSH_MED_ENTRY_POLICY'].includes(key.toUpperCase()))delete env[key]
  return {...env,DSH_MED_USER_INVENTORY:scope.user,DSH_MED_FORMAL_INVENTORY:scope.formal,DSH_MED_ENTRY_POLICY:scope.policy}
}
