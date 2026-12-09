// LOCKED: false
import assert from 'node:assert/strict'
import {readFile, writeFile, readdir, mkdir} from 'node:fs/promises'
import {resolve, join, dirname} from 'node:path'
import {createHash} from 'node:crypto'
import ts from 'typescript'
import {loadUserInventory, userEntryId} from '../../dist/inventory/user-inventory.js'
import {mechanismNames} from '../../dist/authoring/entry-harness.js'
import {formalInventoryRoot, isFormalAdmission} from '../../dist/inventory/formal-inventory.js'
import {completedRepairPolicy,repairSourceLink,repairAdmissionReady} from './repair-plugin.mjs'

assert(process.argv.length === 4 && process.argv[2] === '--out', 'usage: node paper-batch-report.mjs --out BATCH_DIRECTORY')
const root = resolve(process.argv[3]), batch = JSON.parse(await readFile(join(root, 'batch.json'), 'utf8'))
const inventory = await loadUserInventory(batch.inventory)
const observedAt = new Date().toISOString()
const source = JSON.parse(await readFile(batch.manifestPath, 'utf8'))
const distribution = Object.fromEntries(mechanismNames.map(role => [role, {generated: 0, initialGenerated: 0, recoveredGenerated: 0, formal: 0, failed: 0, untested: 0, unsupported: 0, generationFailed: 0}]))
const documents = [], plugins = [], usage = {requests: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0}
/** 数据：运行记录；算法：缺失表示尚未产生，损坏记录明确失败。 */
async function readJson(path) {try {return JSON.parse(await readFile(path, 'utf8'))} catch (error) {if (error.code === 'ENOENT') return null; throw error}}
const replacements = new Map(), acceptedPolicies = new Map(), completedRepairs = new Set(), inferredRepairs = []
for (const name of (await readdir(root)).filter(name => /^repair-\d+$/.test(name)).sort()) {
  const bytes = await readFile(join(root, name, 'completed.jsonl'), 'utf8').catch(error => {if (error.code === 'ENOENT') return ''; throw error})
  for (const line of bytes.split('\n').filter(Boolean)) {
    const result = JSON.parse(line)
    if (result.newEntryId) completedRepairs.add(name + '/' + result.oldEntryId.split('/').at(-1))
    if (result.checksSha256) for (const entryId of new Set([result.oldEntryId, result.newEntryId].filter(Boolean))) {
      const policies = acceptedPolicies.get(entryId) ?? new Set()
      policies.add(result.checksSha256); acceptedPolicies.set(entryId, policies)
    }
    if (!result.newEntryId || result.newEntryId === result.oldEntryId) continue
    const next = replacements.get(result.oldEntryId) ?? new Set()
    next.add(result.newEntryId); replacements.set(result.oldEntryId, next)
  }
}
const paperIdentities = new Map()
/** 数据：本次已完整校验的内存快照；算法：比较固定 PDF 与全文摘要，仅在同一报告内复用派生结果。 */
const paperIdentity = row => {
  if (paperIdentities.has(row)) return paperIdentities.get(row)
  const value = row?.materials.find(file => file.source === 'paper.json')
  if (!value) return null
  const materials = JSON.parse(value.content).materials
  const identity = JSON.stringify(materials.map(material => ({pdf: material.sha256, text: createHash('sha256').update(material.text).digest('hex')})).sort((a,b) => a.pdf.localeCompare(b.pdf)))
  paperIdentities.set(row,identity);return identity
}
/** 数据：已有映射；算法：排除把祖先反向关联为后续修复版。 */
function reaches(from, target, seen = new Set()) {
  if (from === target) return true
  if (seen.has(from)) return false
  seen.add(from)
  return [...replacements.get(from) ?? []].some(next => reaches(next, target, seen))
}
// 已晋级后的会话可能尚未写总结。只按事先冻结的独立规则、同一角色与完整论文恢复关联，不采用模型自报。
for (const name of (await readdir(root)).filter(name => /^repair-\d+$/.test(name)).sort()) {
  for (const directory of (await readdir(join(root,name), {withFileTypes:true})).filter(entry => entry.isDirectory())) {
    const path = join(root,name,directory.name), job = await readJson(join(path,'job.json'))
    if (!job) continue
    const original = inventory.entries.find(row => row.id === job.entryId)
    const originalPaper = paperIdentity(original)
    if (!original || !originalPaper) continue
    // 来源边只连接相同完整论文与角色，不提供检查通过或信任证明。
    const logical = job.logicalOriginalId ? inventory.entries.find(row => row.id === job.logicalOriginalId) : null
    const sourceLink = repairSourceLink(job,logical,original,paperIdentity)
    if (sourceLink && !reaches(sourceLink.to,sourceLink.from)) {
      const next = replacements.get(sourceLink.from) ?? new Set()
      if (!next.has(sourceLink.to)) {
        next.add(sourceLink.to); replacements.set(sourceLink.from,next)
        inferredRepairs.push({kind:'source-lineage-only',oldEntryId:sourceLink.from,newEntryId:sourceLink.to,binding:'prepared logical identity with matching complete PDF/text and mechanism role; no admission credit',job:path})
      }
    }
    if (completedRepairs.has(name + '/' + directory.name)) continue
    const started = await readJson(join(path,'run/started.json'))
    // 同一实现已完成普通准入，但模型服务可能在写总结前失败。必须仍有完整独立审阅及同次真实工具回执。
    if (isFormalAdmission(original) && started?.acceptance?.reviewerSessionId) {
      const acceptance = started.acceptance
      const report = await readJson(join(formalInventoryRoot(batch.inventory),original.installationCheck.report))
      if (report?.independentCheck?.policy.sha256 === acceptance.sha256) {
        const review = await readJson(join(dirname(acceptance.checksPath),'session.json')), session = await readJson(join(path,'run/session.json'))
        const checks = await readFile(acceptance.checksPath).catch(error => {if(error.code==='ENOENT')return null;throw error})
        // 数据：完成的独立规则与当前普通准入；算法：复查改变报告编号时仍保留规则来源，不恢复旧修复会话的成功声明。
        if (review?.finishReason === 'completed' && review.sessionId === acceptance.reviewerSessionId
          && started.entryId === original.id && started.entryVersion === original.version
          && checks && createHash('sha256').update(checks).digest('hex') === acceptance.sha256
          && report.entryId === original.id && report.entryVersion === original.version
          && repairAdmissionReady(original,report,acceptance.sha256)) {
          const currentBytes = await readFile(join(formalInventoryRoot(batch.inventory),original.installationCheck.report))
          assert.equal(createHash('sha256').update(currentBytes).digest('hex'),original.installationCheck.reportSha256,'current admission report changed')
          const policies = acceptedPolicies.get(original.id) ?? new Set(); policies.add(acceptance.sha256); acceptedPolicies.set(original.id,policies)
          inferredRepairs.push({kind:'completed-independent-policy-provenance',oldEntryId:original.id,newEntryId:original.id,checksSha256:acceptance.sha256,binding:'completed reviewer and frozen same-version checks; current ordinary admission independently verified',job:path,reviewerSessionId:review.sessionId,report:original.installationCheck.report})
        }
        if (session?.sessionId) {
          const events = await readJson(join(path,'run/events.json'))
          const proof = completedRepairPolicy(original,report,started,review,checks,events)
          if (proof) {
            const policies = acceptedPolicies.get(original.id) ?? new Set(); policies.add(proof.sha256); acceptedPolicies.set(original.id,policies)
            inferredRepairs.push({oldEntryId:original.id,newEntryId:original.id,checksSha256:proof.sha256,binding:'completed independent review and exact current normal DSH receipt',job:path,proof})
            continue
          }
        }
      }
    }
    let expected = started?.acceptance?.sha256, binding = 'started.json'
    if (!expected) {
      const review = await readJson(join(path,'run/review/session.json'))
      if (!job.checks && review?.finishReason !== 'completed') continue
      const checkPath = job.checks ?? join(path,'run/review/independent.mjs')
      const checks = await readFile(checkPath).catch(error => {if(error.code==='ENOENT')return null;throw error})
      const prompt = await readFile(join(path,'run/prompt.txt'),'utf8').catch(error => {if(error.code==='ENOENT')return null;throw error})
      if (!checks || !prompt?.includes('独立检查原要求：\n' + checks.toString())) continue
      expected = createHash('sha256').update(checks).digest('hex'); binding = 'independent review and frozen repair prompt'
    }
    for (const row of inventory.entries.filter(isFormalAdmission)) {
      if (row.entry.type !== 'dsh-plugin' || row.entry.harness?.role !== original.entry.harness?.role || paperIdentity(row) !== originalPaper || reaches(row.id,original.id)) continue
      const report = await readJson(join(formalInventoryRoot(batch.inventory),row.installationCheck.report))
      if (report?.independentCheck?.policy.sha256 !== expected) continue
      const next = replacements.get(original.id) ?? new Set(); next.add(row.id); replacements.set(original.id,next)
      for (const id of [original.id,row.id]) {const policies=acceptedPolicies.get(id)??new Set();policies.add(expected);acceptedPolicies.set(id,policies)}
      inferredRepairs.push({oldEntryId:original.id,newEntryId:row.id,checksSha256:expected,binding,job:path})
    }
  }
}
/** 数据：机制身份与修复映射；算法：优先通过准入的后续修复版，失败新版不替代可用旧版，每个目标只计一次。 */
function currentVersion(id) {
  const depths = new Map(), active = new Set(), lineage = []
  const visit = (key, depth = 0) => {
    assert(!active.has(key), 'cyclic repair lineage')
    if ((depths.get(key) ?? -1) >= depth) return
    if (!depths.has(key)) lineage.push(key)
    depths.set(key, depth); active.add(key)
    for (const next of replacements.get(key) ?? []) visit(next, depth + 1)
    active.delete(key)
  }
  visit(id)
  const rows = lineage.map(key => inventory.entries.find(row => row.id === key)).filter(Boolean)
  rows.sort((a,b) => Number(isFormalAdmission(b)) - Number(isFormalAdmission(a)) || depths.get(b.id) - depths.get(a.id) || (b.installationCheck?.checkedAt ?? '').localeCompare(a.installationCheck?.checkedAt ?? ''))
  return {stored: rows[0], lineage}
}
/** 数据：当前版本；算法：正式证据从正式目录读取，候选证据仍在原目录，不依赖生成机器的旧安装位置。 */
const reportFor = row => row?.installationCheck ? readJson(join(isFormalAdmission(row) ? formalInventoryRoot(batch.inventory) : batch.inventory, row.installationCheck.report)) : null
/** 数据：生成源码；算法：静态列出导入与敏感调用供宿主审阅，不执行源码，也不宣称安全证明。 */
function inspectSource(content, filename) {
  const ast = ts.createSourceFile(filename, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const imports = [], sensitiveCalls = [], syntaxErrors = ast.parseDiagnostics.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n'))
  const visit = node => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) imports.push(node.moduleSpecifier.text)
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const callee = node.expression.getText(ast)
      if (['fetch', 'eval', 'Function', 'require', 'import', 'process.exit', 'process.kill', 'process.chdir'].includes(callee)) sensitiveCalls.push(callee)
    }
    if (ts.isPropertyAccessExpression(node) && node.getText(ast).startsWith('process.env')) sensitiveCalls.push('process.env')
    ts.forEachChild(node, visit)
  }
  visit(ast)
  const ioImports = imports.filter(s => /^(?:node:)?(?:fs|child_process|http|https|net|tls|vm|worker_threads)(?:\/|$)/.test(s))
  return {filename, imports: [...new Set(imports)], sensitiveCalls: [...new Set(sensitiveCalls)], ioImports, syntaxErrors, sha256: createHash('sha256').update(content).digest('hex')}
}
for (const item of source.items) {
  const directory = join(root, String(item.number).padStart(2, '0'))
  const generated = await readJson(join(directory, 'generate.output.json')), generation = await readJson(join(directory, 'generate.json'))
  const input = await readJson(join(directory, 'source.json')), validation = await readJson(join(directory, 'validate.json'))
  const material = generated?.draft?.paper?.materials?.[0]
  let modelInput = null
  if (material) {
    assert.equal(material.sha256, item.artifact.sha256, 'model material differs from the fixed PDF')
    const textSha256 = createHash('sha256').update(material.text).digest('hex')
    modelInput = {pdfSha256: material.sha256, textCharacters: material.text.length, textBytes: Buffer.byteLength(material.text), textSha256, matchesPreflightText: textSha256 === input?.textSha256, truncated: false}
    await writeFile(join(directory, 'model-fulltext.txt'), material.text)
  }
  const row = {number: item.number, name: item.name, kind: item.kind, input, modelInput, generation, validation, pluginIds: []}
  for (const m of generated?.mechanisms?.mechanisms ?? []) {
    if (m.status === 'unsupported') distribution[m.role].unsupported++
    if (m.outcome === 'failed') distribution[m.role].generationFailed++
  }
  for (const entry of generated?.draft?.receipt?.entries ?? []) {
    const id = userEntryId(entry.type, entry.stable_id), role = entry.harness.role
    const {stored, lineage} = currentVersion(id), check = stored?.installationCheck
    distribution[role].generated++
    distribution[role].initialGenerated++
    distribution[role][stored && isFormalAdmission(stored) ? 'formal' : check ? 'failed' : 'untested']++
    const target = join(root, 'plugins', id.split('/').at(-1)); await mkdir(target, {recursive: true})
    for (const f of entry.materials) {assert(['index.mjs', 'tests.mjs', 'paper.json', 'checks.mjs'].includes(f.filename)); await writeFile(join(target, f.filename), f.content)}
    const currentMaterials = stored ? stored.materials.map(file => ({filename: file.source, content: file.content})) : entry.materials
    const staticReview = currentMaterials.filter(f => f.filename.endsWith('.mjs')).map(f => inspectSource(f.content, f.filename))
    const currentDirectory = stored ? join(isFormalAdmission(stored) ? formalInventoryRoot(batch.inventory) : batch.inventory, 'plugins', stored.id.split('/').at(-1), stored.version) : target
    let detail = null
    const installationReport = await reportFor(stored)
    const verificationPath = check?.reason.match(/; see (.*\/verification\.json)/)?.[1]
    if (verificationPath) detail = await readJson(verificationPath)
    else if (check?.installedPath || installationReport?.outcome?.installedPath) detail = await readJson(join(check?.installedPath ?? installationReport.outcome.installedPath, 'verification.json'))
    const plugin = {number: item.number, paper: item.name, id, registered: inventory.entries.some(row => row.id === id), effectiveEntryId: stored?.id ?? null, lineage, role, description: stored?.entry.description ?? entry.description, limitations: stored?.raw.limitations ?? entry.limitations, harness: stored?.entry.harness ?? entry.harness, draftId: generated.draft.draftId, digest: generated.review.digest, staticReview, directory: currentDirectory, check: check ?? null, verification: detail, independentCheck: installationReport?.independentCheck ?? null}
    await writeFile(join(target, 'record.json'), JSON.stringify(plugin, null, 2) + '\n')
    plugins.push(plugin); row.pluginIds.push(id)
  }
  const calls = join(directory, 'model/_model-calls')
  for (const f of await readdir(calls).catch(error => {if (error.code === 'ENOENT') return []; throw error})) if (f.endsWith('.json')) {
    const call = await readJson(join(calls, f)); usage.requests++
    for (const key of ['inputTokens', 'outputTokens', 'totalTokens']) usage[key] += call.usage[key]
  }
  documents.push(row)
}
const recoveries = await readJson(join(root, 'role-recovery', 'reviewed-for-registration.json')) ?? []
for (const recovery of recoveries) {
  const output = await readJson(resolve(recovery.output)), draft = output?.draft
  assert(draft?.draftId === recovery.draftId && output.review.digest === recovery.digest, 'recovery draft identity changed')
  const entry = draft.receipt.entries[0], id = userEntryId(entry.type, entry.stable_id), role = entry.harness.role
  assert(draft.receipt.entries.length === 1 && role === recovery.role && !plugins.some(plugin => plugin.number === recovery.number && plugin.role === role), 'recovery duplicates an existing paper mechanism')
  const staticReview = []
  for (const file of draft.materialFiles) {
    const bytes = await readFile(file.path)
    assert(createHash('sha256').update(bytes).digest('hex') === file.sha256, 'recovery materials changed')
    if (file.path.endsWith('.mjs')) staticReview.push(inspectSource(bytes.toString('utf8'), file.path))
  }
  const {stored, lineage} = currentVersion(id), check = stored?.installationCheck, installationReport = await reportFor(stored)
  if (stored) {
    staticReview.splice(0, staticReview.length, ...stored.materials.filter(file => file.source.endsWith('.mjs')).map(file => inspectSource(file.content, file.source)))
  }
  distribution[role].generated++
  distribution[role].recoveredGenerated++
  distribution[role][stored && isFormalAdmission(stored) ? 'formal' : check ? 'failed' : 'untested']++
  const document = documents.find(document => document.number === recovery.number)
  assert(document, 'recovery has no source document'); document.pluginIds.push(id)
  plugins.push({number: recovery.number, paper: document.name, id, registered: inventory.entries.some(row => row.id === id), effectiveEntryId: stored?.id ?? null, lineage, role, recovered: true, description: stored?.entry.description ?? entry.description, limitations: stored?.raw.limitations ?? entry.limitations, harness: stored?.entry.harness ?? entry.harness, draftId: draft.draftId, digest: recovery.digest, staticReview, ...(stored ? {directory: join(isFormalAdmission(stored) ? formalInventoryRoot(batch.inventory) : batch.inventory, 'plugins', stored.id.split('/').at(-1), stored.version)} : {}), check: check ?? null, independentCheck: installationReport?.independentCheck ?? null})
}
const formalEntries = inventory.entries.filter(isFormalAdmission)
// 数据：已完成独立审阅的冻结规则；算法：诊断副本即使通过准入，也不能冒充该批独立验收结果。
const policyMismatches = []
for (const row of formalEntries) {
  const expected = acceptedPolicies.get(row.id)
  if (!expected) continue
  const report = await reportFor(row), actual = report?.independentCheck?.policy?.sha256
  if (!expected.has(actual)) policyMismatches.push({entryId: row.id, actual, expected: [...expected]})
}
assert.equal(policyMismatches.length, 0, 'Formal policy differs from the completed independent review: ' + JSON.stringify(policyMismatches))
const historicalFormalMechanisms = formalEntries.filter(row => row.entry.type === 'dsh-plugin' && !plugins.some(plugin => plugin.effectiveEntryId === row.id) && plugins.some(plugin => plugin.lineage.includes(row.id))).map(row => row.id)
const unmappedFormalMechanisms = formalEntries.filter(row => row.entry.type === 'dsh-plugin' && !plugins.some(plugin => plugin.lineage.includes(row.id))).map(row => row.id)
const countBy = key => Object.fromEntries([...new Set(formalEntries.map(key))].sort().map(value => [value, formalEntries.filter(row => key(row) === value).length]))
const formalOrchestration = formalEntries.filter(row => row.entry.harness?.role === 'orchestration')
const declaredLoopReplacement = harness => harness?.replaces?.includes('@deepseek-ai/dsh-agent-loop') ?? false
const orchestrationIntegration = {formalEntryVersions: formalOrchestration.length, declaredLoopReplacementVersions: formalOrchestration.filter(row => declaredLoopReplacement(row.entry.harness)).length, declaredNativeLoopVersions: formalOrchestration.filter(row => !declaredLoopReplacement(row.entry.harness)).length}
const result = {schemaVersion: 1, observedAt, model: batch.settings.model, inventory: batch.inventory, distribution, usage, documents, plugins, recoveredMechanisms: recoveries.length, historicalFormalMechanisms, unmappedFormalMechanisms,
  inferredRepairs,
  orchestrationIntegration,
  v2FormalInventory: {total: formalEntries.length, byType: countBy(row => row.entry.type), byRole: countBy(row => row.entry.harness?.role ?? 'environment'), entries: formalEntries.map(row => ({id: row.id, version: row.version, type: row.entry.type, role: row.entry.harness?.role ?? 'environment', report: row.installationCheck.report}))}}
await writeFile(join(root, 'summary.json'), JSON.stringify(result, null, 2) + '\n')
process.stdout.write(JSON.stringify({distribution, usage, documentsFinished: documents.filter(d => d.generation?.finishedAt).length, plugins: plugins.length, staticFindings: plugins.filter(p => p.staticReview.some(f => f.ioImports.length || f.sensitiveCalls.length)).map(p => ({number: p.number, role: p.role, files: p.staticReview}))}, null, 2) + '\n')
