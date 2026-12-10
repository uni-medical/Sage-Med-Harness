import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {isAbsolute,resolve} from 'node:path'
import {isSnomedMode,validSnomedSetting} from './snomed.js'
import {isReviewedPancrePalFulltextDefault,pancrePalModeEnv,validPancrePalMode} from './pancrepal-fulltext.js'
import {biomcpLegacyAnalysisEnvRefs,reviewedBiomcpAnalysisMode} from './biomcp-analysis.js'
import {appleHealthDuckDbPreviousSource,isReviewedAppleHealthDuckDbPlan} from './apple-health-duckdb.js'
import {isReviewedTaiwanHealthPlan,validTaiwanHealthSetting} from './taiwan-health-mcp.js'
import {healthClawBackendUrl, isReviewedHealthClawBackendPlan, validHealthClawBackendUrl} from './healthclaw-mcp.js'
import {isReviewedTogoKeggPlan, togoKeggOptIn, validTogoKeggOptIn} from './togo-mcp.js'
import {deepResearchEndpointEnv, deepResearchLoopbackUrl, isDeepResearchLoopbackPlan} from './deep-research-mcp.js'
import {isReviewedFhirDslPlan,validFhirDslSetting} from './fhir-dsl.js'
import {chrombpnetModelPath,reviewedToolUniverseDataPlan,toolUniverseExpertPort,validChrombpnetModelPath,validToolUniverseExpertPort} from './tooluniverse-local-data.js'

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const configuredValue = value => typeof value === 'string' && !!value.trim() && value.length <= 4096 && !/[\x00-\x1f\x7f]/.test(value)
const validSetting = (plan, name, value) => configuredValue(value)
  && (!isSnomedMode(plan) || validSnomedSetting(name,value))
  && (!isReviewedTaiwanHealthPlan(plan) || validTaiwanHealthSetting(name,value))
  && (!isReviewedFhirDslPlan(plan) || validFhirDslSetting(name,value))
  && (!reviewedToolUniverseDataPlan(plan)?.directories.includes(name) || isAbsolute(value.trim()))
  && (name!==chrombpnetModelPath || reviewedToolUniverseDataPlan(plan)?.id!=='chrombpnet' || validChrombpnetModelPath(value))
  && (name!==toolUniverseExpertPort || reviewedToolUniverseDataPlan(plan)?.id!=='expert' || validToolUniverseExpertPort(value))
  && (name !== deepResearchEndpointEnv || !isDeepResearchLoopbackPlan(plan) || deepResearchLoopbackUrl(value)!==undefined)
  && (name !== healthClawBackendUrl || !isReviewedHealthClawBackendPlan(plan) || validHealthClawBackendUrl(value))
  && (name !== togoKeggOptIn || !isReviewedTogoKeggPlan(plan) || validTogoKeggOptIn(value))
  && (name !== 'NODE_ENV' || /^(?:development|production|test)$/.test(value.trim()))
  && (name !== pancrePalModeEnv || !isReviewedPancrePalFulltextDefault(plan) || validPancrePalMode(value))
// Only declared service variables. Never turn the form into a process launcher.
export function configurationFields(plan) {
  const names = [...new Set(plan.details?.envRefs ?? [])]
  assert(names.length <= 20 && names.every(n => typeof n === 'string' && /^[A-Z][A-Z0-9_]{1,79}$/.test(n)
    && (n === 'NODE_ENV' || !/^(?:PATH$|HOME$|USERPROFILE$|APPDATA$|LOCALAPPDATA$|TEMP$|TMP$|COMSPEC$|SYSTEMROOT$|SYSTEMDRIVE$|PATHEXT$|HOMEDRIVE$|HOMEPATH$|PROGRAMDATA$|PSMODULEPATH$|ENV$|SHELLOPTS$|VIRTUAL_ENV|CONDA_|NODE|PYTHON|PIP|UV_|NPM_CONFIG_|LD_|DYLD_|DSH_|ELECTRON_|GIT_|BASH_|SSL_CERT_|REQUESTS_CA_BUNDLE$|CURL_CA_BUNDLE$)/i.test(n))), 'Unsupported service environment references')
  const required = plan.details?.requiredEnvRefs ?? []
  assert(Array.isArray(required) && required.every(n => names.includes(n)), 'Required configuration is outside the declared environment')
  return names.map(name => ({name, required: required.includes(name)}))
}
export function configurationIdentity(root, entryId, plan) {
  const fields = configurationFields(plan)
  // Keep prior keys when requirements become optional or a reviewed optional setting is added.
  const identityFields = reviewedBiomcpAnalysisMode(plan) ? biomcpLegacyAnalysisEnvRefs.map(name=>({name,required:true}))
    : isReviewedHealthClawBackendPlan(plan) ? fields.filter(field=>field.name!==healthClawBackendUrl).map(field=>({...field,required:true}))
    : !plan.details?.requiredEnvRefs?.length ? fields.map(field => ({...field,required:true})) : fields
  const source = isReviewedAppleHealthDuckDbPlan(plan) ? appleHealthDuckDbPreviousSource : plan.resolvedSource
  const digest = hash({root:resolve(root),entryId,source,revision:plan.revision ?? null,integrity:plan.details?.integrity,fields:identityFields})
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
    const fields=identity.fields.map(field=>({...field,configured:!recordInvalid && validSetting(plan,field.name,record?.env?.[field.name])}))
    return {entryId,digest:identity.digest,fields,writable,ready:!recordInvalid && fields.every(f=>!f.required || f.configured),
      missingFields:fields.filter(f=>f.required && !f.configured),connectionStatus:'not-checked',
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
    if(isSnomedMode(plan)) {
      assert(!values.ENABLE_SNOMED_TOOLS?.trim() || validSnomedSetting('ENABLE_SNOMED_TOOLS',values.ENABLE_SNOMED_TOOLS),
        'Set ENABLE_SNOMED_TOOLS to true for this SNOMED tool')
      assert(!values.SNOMED_BASE_URL?.trim() || validSnomedSetting('SNOMED_BASE_URL',values.SNOMED_BASE_URL),
        'Enter a Snowstorm HTTP(S) base URL without embedded credentials, query, or fragment')
    }
    if(isReviewedPancrePalFulltextDefault(plan) && values[pancrePalModeEnv]?.trim()) {
      assert(validPancrePalMode(values[pancrePalModeEnv]), 'Set FULLTEXT_MODE to enabled or auto for the full-text tool')
    }
    if(isReviewedTaiwanHealthPlan(plan)) {
      assert(Object.entries(values).every(([name,value])=>!value.trim() || validTaiwanHealthSetting(name,value)),
        'Enter a PostgreSQL connection URL and an optional Redis connection URL')
    }
    if(isReviewedFhirDslPlan(plan)) {
      assert(Object.entries(values).every(([name,value])=>!value.trim() || validFhirDslSetting(name,value)),
        'Enter an HTTP(S) FHIR base URL without credentials, a query, or a fragment, and comma-separated resource types')
    }
    const localData=reviewedToolUniverseDataPlan(plan)
    if(localData) {
      assert(localData.directories.every(name=>!values[name]?.trim() || isAbsolute(values[name].trim())),
        'Enter an absolute directory for each local ToolUniverse data path')
    }
    if(localData?.id==='expert' && values[toolUniverseExpertPort]?.trim()) {
      assert(validToolUniverseExpertPort(values[toolUniverseExpertPort]),'Enter a local TCP port from 1 to 65535 for the ToolUniverse expert console')
    }
    if(localData?.id==='chrombpnet' && values[chrombpnetModelPath]?.trim()) {
      assert(validChrombpnetModelPath(values[chrombpnetModelPath]),'Enter an absolute path to a local .keras file for ChromBPNet')
    }
    if(isDeepResearchLoopbackPlan(plan) && values[deepResearchEndpointEnv]?.trim()) {
      assert(deepResearchLoopbackUrl(values[deepResearchEndpointEnv]),'Enter the Deep Research /api/mcp URL at 127.0.0.1 or [::1]')
    }
    if(isReviewedHealthClawBackendPlan(plan) && values[healthClawBackendUrl]?.trim()) {
      assert(validHealthClawBackendUrl(values[healthClawBackendUrl]),
        'Enter a HealthClaw HTTP(S) FHIR base URL without embedded credentials, query, or fragment')
    }
    if(isReviewedTogoKeggPlan(plan) && values[togoKeggOptIn]?.trim()) {
      assert(validTogoKeggOptIn(values[togoKeggOptIn]),
        'Set TOGOMCP_ENABLE_KEGG to 1 if your use meets the KEGG academic-use terms')
    }
    if(values.NODE_ENV?.trim()) {
      assert(/^(?:development|production|test)$/.test(values.NODE_ENV.trim()),
        'Set NODE_ENV to development, production, or test')
    }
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
        const env=Object.fromEntries(identity.fields.filter(f=>validSetting(plan,f.name,previous?.env?.[f.name])).map(f=>[f.name,previous.env[f.name]]))
        for(const [name,value] of Object.entries(values))if(value.trim())env[name]=value
        assert(identity.fields.every(f=>!f.required || env[f.name]),'Complete the required configuration fields')
        return {kind:'api-key',env}
      })
      }
    } catch {throw new Error('Configuration was not saved. Complete required fields and check native credential storage.')}
    return describe(entryId,plan)
  }
  async function deepResearchEndpoint(entryId,plan) {
    assert(isDeepResearchLoopbackPlan(plan),'The component has no Deep Research endpoint setting')
    const record = await get()?.readRecord?.(configurationIdentity(root,entryId,plan).recordKey)
    return record?.kind==='api-key' ? deepResearchLoopbackUrl(record.env?.[deepResearchEndpointEnv]) : undefined
  }
  return {describe,save,deepResearchEndpoint}
}
