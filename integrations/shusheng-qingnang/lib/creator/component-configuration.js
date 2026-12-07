import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {resolve} from 'node:path'

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const configuredValue = value => typeof value === 'string' && !!value.trim() && value.length <= 4096 && !/[\x00-\x1f\x7f]/.test(value)
// Only declared service variables. Never turn the form into a process launcher.
export function configurationFields(plan) {
  const names = [...new Set(plan.details?.envRefs ?? [])]
  assert(names.length <= 20 && names.every(n => typeof n === 'string' && /^[A-Z][A-Z0-9_]{1,79}$/.test(n)
    && !/^(?:PATH$|HOME$|USERPROFILE$|APPDATA$|LOCALAPPDATA$|TEMP$|TMP$|COMSPEC$|SYSTEMROOT$|SYSTEMDRIVE$|PATHEXT$|HOMEDRIVE$|HOMEPATH$|PROGRAMDATA$|PSMODULEPATH$|ENV$|SHELLOPTS$|VIRTUAL_ENV|CONDA_|NODE|PYTHON|PIP|UV_|NPM_CONFIG_|LD_|DYLD_|DSH_|ELECTRON_|GIT_|BASH_|SSL_CERT_|REQUESTS_CA_BUNDLE$|CURL_CA_BUNDLE$)/i.test(n)), 'Unsupported service environment references')
  const required = plan.details?.requiredEnvRefs ?? []
  assert(Array.isArray(required) && required.every(n => names.includes(n)), 'Required configuration is outside the declared environment')
  return names.map(name => ({name, required: required.includes(name)}))
}
export function configurationIdentity(root, entryId, plan) {
  const fields = configurationFields(plan)
  // Reuse the native record key issued for older plans with an unspecified requirement list.
  const recordFields = plan.details?.requiredEnvRefs === undefined ? fields.map(field => ({...field, required:true})) : fields
  const digest = hash({root:resolve(root),entryId,source:plan.resolvedSource,revision:plan.revision ?? null,integrity:plan.details?.integrity,fields:recordFields})
  return {digest, recordKey:'medical-creator/component-'+digest, fields}
}

/** UI-only writes to the native provider. No value getter or model tool. */
export function createComponentConfiguration({root, provider}) {
  const get = () => typeof provider === 'function' ? provider() : provider
  async function describe(entryId, plan) {
    const identity = configurationIdentity(root,entryId,plan), native = get()
    const writable = typeof native?.modifyRecord === 'function' && typeof native?.readRecord === 'function'
    let record
    if(writable) {try {record=await native.readRecord(identity.recordKey)} catch {throw new Error('Unable to read native component configuration')}}
    const recordInvalid=record!=null && record.kind!=='api-key'
    const fields=identity.fields.map(field=>({...field,configured:!recordInvalid && configuredValue(record?.env?.[field.name])}))
    return {entryId,digest:identity.digest,fields,writable,ready:!recordInvalid && fields.every(f=>!f.required || f.configured),
      missingFields:fields.filter(f=>f.required&&!f.configured),connectionStatus:'not-checked',
      recordInvalid,requiresReset:recordInvalid,
      storage:'native-dsh-credentials',businessVerified:false,paidUseAuthorized:false}
  }
  async function save(entryId,plan,{digest,values,clear=false}) {
    const identity=configurationIdentity(root,entryId,plan), native=get()
    assert(digest===identity.digest,'The component configuration changed; reopen the form')
    assert(typeof native?.modifyRecord==='function' && typeof native?.readRecord==='function','Native credential storage is unavailable')
    assert(values && typeof values==='object' && !Array.isArray(values) && [Object.prototype,null].includes(Object.getPrototypeOf(values)),'Invalid configuration fields')
    assert(Object.keys(values).every(name=>identity.fields.some(f=>f.name===name)),'Only declared configuration fields can be saved')
    assert(Object.values(values).every(v=>typeof v==='string' && v.length<=4096 && !/[\x00-\x1f\x7f]/.test(v)),'Configuration values must be bounded single-line text')
    assert(clear===true || clear===false,'Invalid clear decision')
    try {
      // Native modifyRecord uses undefined to mean no change. Deletion is a
      // separate locked operation; returning undefined from a mutation leaves
      // the previous credential in place.
      if(clear){
        assert(typeof native.deleteRecord==='function','Native credential deletion is unavailable')
        await native.deleteRecord(identity.recordKey)
      }else{
      await native.modifyRecord(identity.recordKey, previous => {
        assert(previous==null || previous.kind==='api-key','Existing native configuration must be explicitly cleared before replacement')
        const env=Object.fromEntries(identity.fields.filter(f=>configuredValue(previous?.env?.[f.name])).map(f=>[f.name,previous.env[f.name]]))
        for(const [name,value] of Object.entries(values))if(value.trim())env[name]=value
        assert(identity.fields.every(f=>!f.required || env[f.name]),'Complete the required configuration fields')
        return {kind:'api-key',env}
      })
      }
    } catch {throw new Error('Configuration was not saved. Complete required fields and check native credential storage.')}
    return describe(entryId,plan)
  }
  return {describe,save}
}
