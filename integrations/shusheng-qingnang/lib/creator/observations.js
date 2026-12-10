import {contentHash} from './artifacts.js'

// A task-scoped tool claim. The artifact audit checks byte identity separately.
function shellFileSelfCheck(name, result) {
  if (!['pwsh', 'bash'].includes(name) || result?.kind !== 'task-file-self-check' || typeof result.ok !== 'boolean') return
  const {path, artifactSha256, checks} = result
  if (typeof path !== 'string' || path.length > 4096 || /[\u0000-\u001f:]/.test(path)) return
  const relativePath = path.replaceAll('\\', '/')
  if (!relativePath.split('/').every(part => part.trim() && !['.', '..'].includes(part) && !/[ .]$/.test(part))) return
  if (typeof artifactSha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(artifactSha256)) return
  if (!Array.isArray(checks) || !checks.length || checks.length > 20 || !checks.every(check =>
    typeof check?.id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(check.id) && typeof check.passed === 'boolean')) return
  if (new Set(checks.map(check => check.id)).size !== checks.length) return
  return {path: relativePath, sha256: artifactSha256.toLowerCase(), passed: result.ok && checks.every(check => check.passed),
    checks: checks.map(({id, passed}) => ({id, passed}))}
}
/** Keep compact native tool observations, never the entire Skill or web page. */
export function observeToolCall(name, input, artifactChecks = []) {
  let args = input
  try { if (typeof input === 'string') args = JSON.parse(input) } catch { return undefined }
  const check = artifactChecks.find(item => item.tool === name)
  if (check) {
    const contract = {passField:check.passField, ...(check.requiredCriteria ? {requiredCriteria:check.requiredCriteria} : {}), passed:null}
    if (check.pathField) {
      const file = args?.[check.pathField]
      if (typeof file === 'string' && file.trim() && file.length <= 4096 && !/[\u0000:]/.test(file)) {
        const relativePath = file.replaceAll('\\', '/')
        if (relativePath.split('/').every(part=>part && part !== '.' && part !== '..')) return {artifactCheck:{...contract,pathField:check.pathField,path:relativePath}}
      }
    } else if (typeof args?.[check.inputField] === 'string') {
      return {artifactCheck:{...contract,sha256:contentHash(args[check.inputField]),inputField:check.inputField}}
    }
  }
  if (['write', 'edit'].includes(name) && typeof args?.file_path === 'string') return {artifactPath: args.file_path}
  if (['read', 'read_image'].includes(name) && typeof args?.file_path === 'string') return {inputPath: args.file_path, access: name === 'read_image' ? 'image-tool' : 'text-tool'}
  if (name === 'med_calc') {
    const rawList = [...(Array.isArray(args?.files) ? args.files : []), ...(Array.isArray(args?.fileSpecs) ? args.fileSpecs : [])]
    const inputPaths = rawList.map(item => typeof item === 'string' ? item : item?.path).filter(p => typeof p === 'string' && p.trim() && p.length <= 4096).slice(0, 16)
    if (inputPaths.length) return {inputPaths, access: 'calc-preload'}
  }
  if (name === 'skill' && typeof args?.name === 'string') return {requestedSkill: args.name.slice(0,200)}
  if (name === 'medical_mcp_connect' && typeof args?.entryId === 'string') return {mcpEntryId:args.entryId,connectionAction:args.action}
  if ((name === 'web_fetch' || name === 'med_http_query') && typeof args?.url === 'string') {
    try { const url = new URL(args.url); return {sourceHost: url.hostname} } catch {}
  }
  return undefined
}

export function observeToolResult(call, message) {
  const text = (message?.content ?? []).filter(c => c.type === 'text').map(c => c.text).join('\n')
  const base = {...call.observation}
  if(message?.isError) {
    base.reportedOutcome='failure'
    base.businessVerified=false
  }
  if(call.name==='read'&&!message?.isError&&text.includes('<type>file</type>')) {
    // Native read envelopes can end at EOF while a single long line was cut.
    // Record the indication, never infer complete reading from tool completion.
    if(/\.\.\. \(line truncated to \d+ chars\)(?:\r?\n|$)/.test(text))base.contentState='truncation-indicated'
    else if(/\((?:Output capped\. )?Showing lines \d+-\d+(?: of \d+)?\. Use offset=\d+ to continue\.\)/.test(text))base.contentState='continuation-indicated'
  }
  // A tool's explicit JSON claim is separate from native completion and from
  // independent task validation. Never copy arbitrary error text into receipts.
  if(text.length<=524288) {
    let claimed;try{claimed=JSON.parse(text)}catch{}
    if (!message?.isError && !base.artifactCheck) {
      const fileSelfCheck = shellFileSelfCheck(call.name, claimed)
      if (fileSelfCheck) return {...base, fileSelfCheck, businessVerified:false}
    }
    const emptyCliResult = /^cli_[A-Za-z0-9_-]+_[a-f0-9]{12}$/.test(call.name)
      && typeof claimed?.entryId==='string' && claimed.entryId.startsWith('cli:')
      && claimed.exitCode===0 && claimed.signal===null && !claimed.stdoutTruncated && !claimed.stderrTruncated
      && (claimed.ok===true || claimed.ok===null) && typeof claimed.stdout==='string' && !claimed.stdout.trim()
    if(!message?.isError && (emptyCliResult || claimed?.outputStatus==='protocol-output' && claimed.ok===null)) {
      base.reportedOutcome='unverified'
      base.businessVerified=false
    } else if(!message?.isError&&claimed&&typeof claimed==='object'&&!Array.isArray(claimed)&&Object.hasOwn(claimed,'ok')&&typeof claimed.ok==='boolean') {
      base.reportedOutcome=claimed.ok?'success':'failure'
      base.businessVerified=false
      if(claimed.ok&&!message.isError) {
        const validPath=value=>typeof value==='string'&&value.trim()&&value.length<=4096&&!value.includes('\0')
        if(!base.artifactPath&&Object.hasOwn(claimed,'outputPath')&&validPath(claimed.outputPath)) {
          base.artifactPath=claimed.outputPath
          base.artifactOrigin='tool-reported-output'
        }
        if(Object.hasOwn(claimed,'outputPaths')&&Array.isArray(claimed.outputPaths)&&claimed.outputPaths.length<=100) {
          const paths=[...new Set(claimed.outputPaths.filter(validPath))]
          if(paths.length)base.artifactPaths=paths
        }
      }
    }
  }
  if(call.name==='medical_mcp_connect'){
    let result;try{result=JSON.parse(text)}catch{}
    const states=['not-connected','ready','requires-configuration','requires-approval','failed','cancelled','cleanup-incomplete','unknown-component']
    const value=result?.status==='ok'?result.components?.find(row=>row.entryId===base.mcpEntryId)?.status:result?.status
    return {...base,connectionStatus:states.includes(value)?value:'unverified'}
  }
  if (base.artifactCheck) {
    let result
    try { result = JSON.parse(text) } catch {}
    const fileHash = base.artifactCheck.pathField && !message.isError && typeof result?.artifactSha256 === 'string' && /^[a-f0-9]{64}$/.test(result.artifactSha256) ? result.artifactSha256 : undefined
    const claimedPass = !message.isError && typeof result?.[base.artifactCheck.passField] === 'boolean' ? result[base.artifactCheck.passField] : null
    const required = base.artifactCheck.requiredCriteria ?? []
    const criteria = required.map(id => {
      const rows = Array.isArray(result?.checks) ? result.checks.filter(c => c?.id === id) : []
      return {id, passed: rows.length === 1 && typeof rows[0].passed === 'boolean' ? rows[0].passed : null}
    })
    const passed = base.artifactCheck.pathField && !fileHash ? null
      : claimedPass === false || criteria.some(c => c.passed === false) ? false
      : claimedPass === true && criteria.every(c => c.passed === true) ? true : null
    return {...base, artifactCheck: {...base.artifactCheck, ...(fileHash ? {sha256:fileHash} : {}), passed, claimedPass, ...(required.length ? {criteria} : {}), resultDigest: contentHash(text)}}
  }
  if (call.name === 'skill') {
    const loaded = text.match(/<skill_content name=["']([^"']+)["']>/)?.[1]
    const resourceBase = text.match(/Base directory for this skill:\s*([^\r\n]+)/)?.[1]?.trim()
    return {...base, ...(loaded ? {loadedSkill: loaded} : {}), ...(resourceBase ? {resourceBase} : {}), loadResult: !message.isError && loaded && resourceBase ? 'content-returned' : 'unverified'}
  }
  if (call.name === 'web_fetch' || call.name === 'med_http_query') {
    if (call.name === 'med_http_query' && !message?.isError && text.length <= 524288) {
      try {
        const parsed = JSON.parse(text)
        if (typeof parsed?.finalUrl === 'string') {
          base.sourceHost = new URL(parsed.finalUrl).hostname
        }
      } catch {}
    }
    const suspected = /checking your browser|recaptcha|haphash|cf-chl-|cloudflare ray id|vérification de la connexion/i.test(text)
    return {...base, contentState: message.isError ? 'tool-error' : suspected ? 'challenge-page-suspected' : 'unassessed', businessVerified: false}
  }
  return Object.keys(base).length ? base : undefined
}
