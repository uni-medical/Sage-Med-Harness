import { createHash } from 'node:crypto'
import {validateCheck,calibrateChecks} from './scoring.js'
import {validateV3} from './evaluation-v3.js'
import {verifiedReadableInputs} from './readable-inputs.js'
import {validateToolEvidenceSpec, validateCapabilityBindings} from './tool-evidence.js'
export const CREATOR_ID = 'qingnang-creator:medical-create'
export const STANDARD_ID = 'qingnang-creator:medical-research'
export const REVIEWER_ID = 'qingnang-creator:reviewer'
export const DEFAULT_OPTIMIZE_MAX_ROUNDS = 1
export const clone = value => JSON.parse(JSON.stringify(value))
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`
  return JSON.stringify(value)
}
export const digest = value => createHash('sha256').update(canonical(value)).digest('hex')
export function ensure(ok, message) { if (!ok) throw new Error(message) }
const text = (v, label, limit = 100000) => { ensure(typeof v === 'string' && v.trim() && v.length <= limit, `Invalid ${label}`); return v }
const integer = (v, min, max, label) => { ensure(Number.isSafeInteger(v) && v >= min && v <= max, `Invalid ${label}`); return v }
function jsonValue(value, depth = 0) {
  ensure(depth < 30, 'Contract nesting limit exceeded')
  if (typeof value === 'number') ensure(Number.isFinite(value), 'Non-finite contract number')
  else if (value && typeof value === 'object') {
    ensure(Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null, 'Contract requires plain JSON')
    for (const [key, item] of Object.entries(value)) { ensure(!['__proto__', 'prototype', 'constructor'].includes(key), 'Unsafe contract key'); jsonValue(item, depth + 1) }
  } else ensure(value === null || ['string', 'boolean'].includes(typeof value), 'Contract requires JSON values')
}

/** Only public field names belong here. Never infer a schema from private checks. */
export function validateDelivery(spec) {
  ensure(spec && typeof spec === 'object' && !Array.isArray(spec) &&
    Object.keys(spec).every(k => ['format','requiredFields'].includes(k)) &&
    spec.format === 'json', 'Expected a JSON delivery specification')
  const fields = spec.requiredFields
  ensure(Array.isArray(fields) && fields.length > 0 && fields.length <= 64 &&
    fields.every(k => typeof k === 'string' && k.length > 0 && k.length <= 80 && k.trim() === k &&
      !/[\x00-\x1f]/.test(k) && !['__proto__','constructor','prototype'].includes(k)) &&
    new Set(fields).size === fields.length, 'Expected 1–64 unique JSON delivery field names')
  return {format:'json',requiredFields:[...fields]}
}

/** Deterministic checks or an explicitly labelled rubric judge. */
export function validateContract(input) {
  ensure(input && typeof input === 'object', 'A task contract is required')
  jsonValue(input)
  const c = clone(input)
  if (c.delivery !== undefined) c.delivery = validateDelivery(c.delivery)
  c.name = text(c.name, 'name', 200)
  ensure(Array.isArray(c.tasks) && c.tasks.length > 0 && c.tasks.length <= 30, 'Provide 1–30 frozen tasks')
  const ids = new Set()
  for (const t of c.tasks) {
    text(t.id, 'task id', 100); ensure(!ids.has(t.id), 'Duplicate task id'); ids.add(t.id)
    text(t.input, 'task input')
    t.checks ??= []
    ensure(Array.isArray(t.checks) && t.checks.length <= 50, 'Invalid checks')
    for (const check of t.checks) validateCheck(check)
    ensure(t.outputFile===undefined||t.outputFile===null||typeof t.outputFile==='string','Invalid outputFile')
    if(typeof t.outputFile==='string')safeRelative(t.outputFile)
    t.files ??= {}
    ensure(t.files && typeof t.files === 'object' && !Array.isArray(t.files), 'Invalid fixture files')
    ensure(Object.keys(t.files).length <= 100, 'Too many fixture files')
    const fileNames = Object.keys(t.files).map(n => n.toLowerCase())
    ensure(new Set(fileNames).size === fileNames.length, 'Fixture paths collide on Windows')
    for (const [name, value] of Object.entries(t.files)) { safeRelative(name); ensure(typeof value === 'string' && value.length <= 1000000, 'Invalid fixture content') }
    verifiedReadableInputs(t)
    if (t.attachments !== undefined) {
      ensure(Array.isArray(t.attachments) && t.attachments.length <= 100, 'Invalid fixture attachments')
      for (const item of t.attachments) {
        ensure(item && typeof item === 'object' && Object.keys(item).every(k => ['path', 'name', 'sha256'].includes(k)), 'Invalid fixture attachment')
        text(item.path, 'attachment path', 4096); safeRelative(item.name)
        ensure(!/[\x00-\x1f]/.test(item.path), 'Invalid attachment path')
        ensure(item.sha256 === undefined || /^[a-f0-9]{64}$/i.test(item.sha256), 'Invalid attachment SHA-256')
      }
    }
    if(typeof t.outputFile==='string')ensure(!['materials.json',...Object.keys(t.files),...(t.attachments??[]).map(a=>a.name)].some(name=>name.toLowerCase()===t.outputFile.toLowerCase()),'Scored output cannot be an input fixture or material manifest')
    if(t.toolEvidence!==undefined)t.toolEvidence=validateToolEvidenceSpec(t.toolEvidence)
  }
  if(c.capabilityBindings!==undefined)c.capabilityBindings=validateCapabilityBindings(c.capabilityBindings)
  c.evaluation ??= { mode: 'checks' }
  ensure(c.evaluation.targetScore===undefined&&c.targetScore===undefined,'Target-score stopping is not supported; use maxRounds and patience')
  ensure(['checks', 'rubric'].includes(c.evaluation.mode), 'Choose checks or rubric evaluation')
  ensure(c.evaluation.protocol===undefined||['rsi-v2','rsi-v3'].includes(c.evaluation.protocol),'Unsupported evaluation protocol')
  const modern=c.evaluation.protocol==='rsi-v3',strict=modern||c.evaluation.protocol==='rsi-v2'
  c.evaluation.acceptancePolicy ??= strict ? 'quality-first' : 'pareto'
  ensure(['quality-first','pareto'].includes(c.evaluation.acceptancePolicy),'Invalid acceptance policy')
  if(c.evaluation.repetitions!==undefined||strict)c.evaluation.repetitions=integer(c.evaluation.repetitions??(modern?2:1),modern?2:1,5,'repetitions')
  if (c.evaluation.strictJson !== undefined) {
    ensure(modern && c.evaluation.mode === 'checks' && typeof c.evaluation.strictJson === 'boolean' &&
      c.tasks.every(t => t.checks.some(check => check.type.startsWith('json-'))), 'strictJson requires RSI v3 JSON checks on each task')
  }
  validateV3(c)
  if(c.evaluation.mode==='checks')for(const task of c.tasks)calibrateChecks(task,strict,c.evaluation)
  else ensure(c.tasks.every(task=>task.calibration===undefined),'Rubric calibration is an independent review, not deterministic scorer fixtures')
  if(strict)ensure(c.tasks.every(task=>task.checks.every(check=>check.type!=='contains'&&check.type!=='min-length'||!check.required)),'RSI v2 required answers need typed/exact checks or a rubric; presence and length cannot establish correctness')
  if(strict&&!modern&&c.evaluation.mode==='checks')ensure(c.tasks.every(task=>task.checks.some(check=>check.required===true)),'RSI v2 checks need at least one required answer per task')
  if (c.evaluation.mode === 'checks') ensure(c.tasks.every(t => t.checks.length), 'Each task requires checks')
  else text(c.evaluation.rubric, 'frozen review rubric', 20000)
  // Historical omissions retain their meaning; explicit null skips only the
  // absolute score floor, never validity, evidence or improvement checks.
  if (c.evaluation.qualityFloor === undefined) c.evaluation.qualityFloor = 0.8
  c.evaluation.minGain ??= 0.01
  for (const key of ['qualityFloor', 'minGain']) ensure(key === 'qualityFloor' && c.evaluation[key] === null || Number.isFinite(c.evaluation[key]) && c.evaluation[key] >= 0 && c.evaluation[key] <= 1, `Invalid ${key}`)
  c.maxRounds = c.maxRounds===null?null:integer(c.maxRounds ?? DEFAULT_OPTIMIZE_MAX_ROUNDS, 1, 20, 'maxRounds')
  c.patience = integer(c.patience ?? 1, 1, 20, 'patience')
  if (c.allowedChanges !== undefined) c.allowedChanges = validateAllowedChanges(c.allowedChanges)
  c.timeoutMs = c.timeoutMs===null?null:integer(c.timeoutMs ?? 180000, 1000, 3600000, 'timeoutMs')
  // External task dispatch uses scoped human service authorization; installing
  // a bundle never substitutes for business-call approval.
  // This is not a sandbox for arbitrary third-party code or hidden billing.
  c.paidServices ??= []
  ensure(Array.isArray(c.paidServices) && c.paidServices.length <= 30, 'Invalid paid services')
  for (const s of c.paidServices) text(s, 'paid service', 300)
  c.scope = 'Task-output acceptance; no clinical or scientific discovery validation is implied.'
  return c
}

export function validateProposal(input) {
  ensure(input&&typeof input==='object'&&!Array.isArray(input),'RSI v2 candidate requires a bounded proposal')
  ensure(Object.keys(input).every(key=>['hypothesis','changeSummary','expectedEffect'].includes(key)),'Invalid proposal fields')
  return Object.fromEntries(['hypothesis','changeSummary','expectedEffect'].map(key=>[key,text(input[key],`proposal ${key}`,2000)]))
}

/** A reusable agent can be built before there is a benchmark or a score. */
export function validateBuildContract(input) {
  ensure(input && typeof input === 'object', 'A build description is required')
  jsonValue(input)
  const c = clone(input)
  if (c.delivery !== undefined) c.delivery = validateDelivery(c.delivery)
  c.name = text(c.name, 'name', 200)
  ensure(c.tasks === undefined || Array.isArray(c.tasks) && c.tasks.length === 0, 'Build mode does not accept benchmark tasks; explicitly start optimization when requested')
  ensure(c.evaluation == null, 'Build mode does not run an evaluator')
  c.tasks = []; c.evaluation = null
  c.maxRounds = c.maxRounds===null?null:integer(c.maxRounds ?? DEFAULT_OPTIMIZE_MAX_ROUNDS, 1, 20, 'maxRounds')
  c.patience = integer(c.patience ?? 1, 1, 20, 'patience')
  if (c.allowedChanges !== undefined) c.allowedChanges = validateAllowedChanges(c.allowedChanges)
  c.timeoutMs = c.timeoutMs == null ? null : integer(c.timeoutMs, 1000, 3600000, 'timeoutMs')
  c.paidServices ??= []
  ensure(Array.isArray(c.paidServices) && c.paidServices.length <= 30, 'Invalid paid services')
  for (const s of c.paidServices) text(s, 'paid service', 300)
  c.scope = 'Agent construction and user-directed use; no evaluation or improvement claim.'
  return c
}

export function safeRelative(name) {
  ensure(typeof name === 'string' && name.length > 0 && name.length < 240 && !/[\\<>:"|?*\x00-\x1f]/.test(name) && !name.startsWith('/'), 'Unsafe relative path')
  ensure(name.split('/').every(p => p && p !== '.' && p !== '..' && !/[. ]$/.test(p) && !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i.test(p)), 'Unsafe relative path')
  return name
}

export const CHANGE_DOMAINS = ['prompts', 'domain-resources', 'runtime-controls']
export function validateAllowedChanges(value) {
  ensure(Array.isArray(value) && value.length > 0 && value.length <= CHANGE_DOMAINS.length && value.every(x => CHANGE_DOMAINS.includes(x)) && new Set(value).size === value.length, 'allowedChanges must be a nonempty unique subset of prompts, domain-resources, runtime-controls; omit it for automatic scope')
  return [...value]
}

/** Structural bounds are deterministic. Shared plugin code still needs the
 * existing Critic's semantic screen; this is not an arbitrary-code sandbox. */
export function validateModificationScope(parent, candidate, allowedChanges) {
  const allowed = allowedChanges === undefined ? CHANGE_DOMAINS : validateAllowedChanges(allowedChanges)
  const fields = { instructions: 'prompts', tools: 'domain-resources', toolConfigs: 'domain-resources', entries: 'domain-resources', bindings: 'domain-resources', skills: 'domain-resources', mcps: 'domain-resources', clis:'domain-resources', externalServices: 'domain-resources', runtime: 'runtime-controls' }
  const shared = ['files', 'dependencies', 'customPlugins', 'composition', 'artifactChecks']
  const changed = [...new Set([...Object.keys(parent), ...Object.keys(candidate)])].filter(k => canonical(parent[k]) !== canonical(candidate[k]))
  const blocked = changed.filter(key => Object.hasOwn(fields, key) ? !allowed.includes(fields[key]) : shared.includes(key) ? !allowed.some(x => x === 'domain-resources' || x === 'runtime-controls') : true)
  ensure(blocked.length === 0, `Frozen components changed outside allowedChanges: ${blocked.join(', ')}. Keep spec.name and other frozen fields identical to the parent version when staging a comparison candidate.`)
  return { allowedChanges: [...allowed], domains: [...new Set(changed.filter(k => Object.hasOwn(fields, k)).map(k => fields[k]))], sharedImplementation: changed.filter(k => shared.includes(k)), boundary: 'structural-fields-plus-semantic-review; not arbitrary-code isolation' }
}

/** Auto derives changed families; legacy explicit kinds retain their bounds. */
export function validateIntervention(parent, candidate, kind = 'auto', allowedChanges) {
  const families = { instructions: ['instructions'], tools: ['tools', 'toolConfigs', 'entries', 'bindings', 'skills', 'mcps', 'clis', 'dependencies', 'customPlugins', 'files', 'externalServices'], composition: ['composition'], runtime: ['runtime'], output: [] }
  ensure(kind === 'auto' || Object.hasOwn(families, kind), 'Intervention must be auto, instructions, tools, composition, runtime, or output')
  const keys = new Set([...Object.keys(parent), ...Object.keys(candidate)])
  const changed = [...keys].filter(k => canonical(parent[k]) !== canonical(candidate[k]))
  if (kind !== 'auto') ensure(changed.every(k => families[kind].includes(k)), `Frozen components changed: ${changed.filter(k => !families[kind].includes(k)).join(', ')}`)
  const scope = validateModificationScope(parent, candidate, allowedChanges)
  // Model identity and sampling stay fixed within a comparison. Output caps
  // and execution budgets are harness settings, not learned model parameters.
  const route = spec => Object.fromEntries(['provider', 'model', 'reasoningEffort'].filter(k => spec.runtime?.agentOptions?.[k] !== undefined).map(k => [k, spec.runtime.agentOptions[k]]))
  ensure(canonical(route(parent)) === canonical(route(candidate)), 'Frozen model route changed; create a separate experiment for another model')
  if (kind !== 'output') ensure(changed.length > 0, 'Candidate has no modification')
  const actual = Object.entries(families).filter(([key, fields]) => key !== 'output' && changed.some(k => fields.includes(k))).map(([key]) => key)
  if (changed.includes('artifactChecks') && !actual.includes('tools')) actual.push('tools')
  return { kind: kind === 'auto' ? actual.length === 1 ? actual[0] : 'combined' : kind, changed, families: kind === 'output' ? ['output'] : actual, scope }
}
