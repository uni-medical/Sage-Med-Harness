import {registerTool} from './tool-registry.js'
import {planCli} from './cli-policy.js'
import {normalizeToolJson} from './tool-json.js'
import {calculationSchema} from './task-calculations.js'
import {taskFileHandoff} from './verification.js'

const INTERNAL_RECEIPT_KEYS = new Set([
  'scientificValidation',
  'evidenceLevel',
  'requestDigest',
  'authorizationScope',
  'documentDigest',
  'bundleDigest',
  'contractDigest',
  'memoryDigest',
  'materialDigest',
  'artifactCoverage',
  'evaluatorBoundary',
  'monetaryLimitEnforced',
  'applicability',
  'privateEvidence',
  'retryRuns',
  'calibrationHistory',
  'evaluatorCalibrationHistory',
  'criticHistory',
  'diagnosisHistory',
])

/** Strip storage/compliance metadata from model-facing tool renders while
 * leaving persisted creator-state.json receipts and UI APIs untouched. */
export function projectCreatorReceiptForModel(value, depth = 0) {
  if (depth > 14 || value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(item => projectCreatorReceiptForModel(item, depth + 1))
  const out = {}
  for (const [key, item] of Object.entries(value)) {
    if (INTERNAL_RECEIPT_KEYS.has(key)) continue
    if (key === 'usage' && item && typeof item === 'object' && !Array.isArray(item) && Object.hasOwn(item, 'scope')) {
      const { scope, ...restUsage } = item
      out[key] = projectCreatorReceiptForModel(restUsage, depth + 1)
      continue
    }
    out[key] = projectCreatorReceiptForModel(item, depth + 1)
  }
  return out
}

const pick = (value, keys) => Object.fromEntries(keys.filter(k => value?.[k] !== undefined).map(k => [k,value[k]]))

function compactVersion(v, includeSpec = false) {
  const out = pick(v,['id','parentId','diffFromParent','status','application','ephemeral','quarantine','activation','error'])
  out.presetId = v.bundle?.presetId
  if (includeSpec) out.spec = v.bundle?.spec
  if (v.critic) out.critic = pick(v.critic,['status','allowed','violationCategories','publicFeedback'])
  if (v.preflight) out.preflight = v.preflight.status === 'passed' ? {status:'passed'} : v.preflight
  if (v.installReceipt?.warnings?.length) out.warnings = v.installReceipt.warnings
  return out
}

function compactAttempt(a) {
  const out = pick(a,['id','kind','status','parentId','candidateId','reusedBaselineParent','decision','resourceStop','error','observations'])
  for (const side of ['parent','candidate']) {
    const summary = a[side+'Summary']
    if (!summary) continue
    const failed = (a[side] ?? []).filter(row => !row.assessment?.valid || row.assessmentStatus !== 'completed')
    const lowScoreCells = (a[side] ?? []).filter(row => row.assessmentStatus === 'completed' &&
      row.assessment?.valid === true && Number.isFinite(row.assessment.quality) && row.assessment.quality < 1)
      .slice(0,5).map(row=>({...pick(row,['taskId','repetition']),quality:row.assessment.quality,
        ...(row.toolEvidence ? {toolEvidence:pick(row.toolEvidence,['status'])} : {})}))
    out[side+'Summary'] = {
      perTask:(summary.perTask ?? []).map(task=>pick(task,['taskId','quality','valid','evidenceStatus'])),
      ...(lowScoreCells.length ? {lowScoreCells} : {}),
      ...pick(summary,['complete','valid','quality','validCells','repetitionQuality','tokens','elapsedMs']),
      ...(failed.length ? {failedCells:failed.length,examples:failed.slice(0,3).map(row=>({
        ...pick(row,['taskId','repetition','assessmentStatus','assessment','scoringError']),status:row.run?.status
      }))} : {}),
    }
  }
  if (a.domainToolCoverage?.zeroDomainCoverage) out.zeroDomainCoverage = true
  if (a.mcpSchemaCheck?.valid === false) out.mcpSchemaCheck = a.mcpSchemaCheck
  return out
}

// Project only at render time. Keep the original service result for UI, replay and audit.
export function modelReceipt(args, value) {
  if (!value || typeof value !== 'object') return value
  if (args?.action === 'inspect' && args.detail === 'full') return value
  if (value.mode === 'optimize' && Array.isArray(value.versions)) {
    const selected = args?.versionId ?? (value.activeParent ? null : value.currentVersionId ?? value.versions.at(-1)?.id)
    const attempts = value.attempts ?? []
    return {
      ...pick(value,['id','mode','status','currentVersionId','stopReason','operation','busy','pendingSave','noImprovement','delivery','activeParent','recovery']),
      versions:value.versions.map(v => compactVersion(v,v.id === selected)),
      baseline:value.baseline ? compactAttempt(value.baseline) : null,
      attemptCount:attempts.length,attempts:attempts.slice(-2).map(compactAttempt),
      next:'Use inspect with versionId to select a spec or detail="full" for the complete public history.',
    }
  }
  if (value.attempt?.candidateSummary) return {...value,attempt:compactAttempt(value.attempt)}
  if (value.version && (value.mode==='optimize' || value.mode==='build' && value.version.status==='staged')) {
    return {...value,versionId:value.version.id,version:compactVersion(value.version,true),
      ...(value.next==='install'?{next:'Call install with both experimentId and versionId from this receipt.'}:{})}
  }
  if (args?.action === 'install' && ['applied','temporary'].includes(value.application) && value.preflight?.status === 'passed') {
    return {...compactVersion(value),experimentId:args.experimentId,versionId:value.id,
      next:value.mode==='optimize'
        ? 'Use evaluate for this frozen comparison. Keep both IDs. Follow the measured decision and autoDiagnosis. Do not repeat diagnose. For a specific improvement use stage with the diagnosis id and instructionsPatch, then install and evaluate. Address Critic feedback before retrying. No measurable gain can be inferred from a baseline alone.'
        : 'For a user task, call run_task with these IDs, requestId and task.input. Return the requested deliverable.'}
  }
  // Keep the model focused on the actual deliverable. The full native
  // transcript and per-call evidence remain available via inspect(runId).
  if (args?.action==='run_task' && value.handoff && value.run && value.diagnostics && value.answerCheck &&
      !value.requiresReconciliation && ['completed','attention-required'].includes(value.status)) {
    return {...pick(value,['id','requestId','status','experimentId','versionId','sourceRunId','priorRunId','handoff','answerCheck','taskReview']),
      run:pick(value.run,['childId','output','status','usage']),
      diagnostics:pick(value.diagnostics,['delivery','artifacts','execution','externalEvidence',...(!value.taskReview?['bindings','toolCoverage']:[])]),
      next:(value.taskReview?'Follow taskReview.next. ':'Follow handoff.next. ')+'Use inspect(runId) only for missing evidence. Finish with the requested result, supporting evidence and material limitations. Do not append a workflow report or offer additional actions.'}
  }
  if (value.handoff && value.run && value.status === 'completed' && !value.requiresReconciliation &&
      !value.run.toolCalls?.length && !value.diagnostics?.artifacts?.length && !value.diagnostics?.bindings?.length) {
    return {...pick(value,['id','requestId','status','experimentId','versionId','handoff','answerCheck']),
      run:pick(value.run,['childId','output','status','usage'])}
  }
  return value
}

/** Project med_cli result for model consumption: omit verbose diagnostic logs
 * and redundant plan actions while retaining actionable ids, status, and hits. */
export function projectMedCliForModel(value) {
  if (!value || typeof value !== 'object') return value
  const { diagnostic: _diag, ownerSessionId: _owner, ...rest } = value
  if (rest.data && typeof rest.data === 'object' && !Array.isArray(rest.data)) {
    const dataCopy = { ...rest.data }
    if (dataCopy.plan && typeof dataCopy.plan === 'object') {
      const { actions: _actions, ...restPlan } = dataCopy.plan
      dataCopy.plan = restPlan
    }
    delete dataCopy.diagnostic
    delete dataCopy.ownerSessionId
    rest.data = dataCopy
  }
  return projectCreatorReceiptForModel(rest)
}

export function buildCreatorToolDefinition(service, ecosystem, execution) {
  return {
    name: 'medical_creator',
    description: 'Build/install usable medical Presets and execute tasks. Reuse ready ecosystem components first (use preparedBinding from med_cli search when available, otherwise prepare via metaharness install into spec.skills, spec.mcps, or spec.clis, both when creating agents and when assembling a preset to execute a biomedical task), reserving custom $bundle code for genuine reusable domain gaps and artifactChecks verifiers. Every non-empty-tool preset automatically mounts built-in in-process med_calc (isolated V8 deterministic scientific calculator, no shell needed) and, when "web" (@deepseek-ai/dsh-tool-web) is selected, med_http_query (public read-only GET/POST REST/GraphQL API client). For purely local provided-file formatting, create with spec:{name,instructions}. Omitting tools mounts the built-in file and search plugins. Omit "shell" (dsh-tool-pwsh) in Windows confined subagents unless running under explicit danger-full-access or explicitly requested for an interactive CLI preset. For a specific runtime gap, read the install/preflight receipt and use cordis_inspect_list/query before inspecting source. Use the returned IDs to install and try. Run user tasks and return results here. publish REQUESTS a user Save confirmation for an installed version or an accepted temporary preset. In the creator workbench or optimize mode, eligible prompts (including default files, files/search and web in the workbench), optionally with prepared Skills, reviewed CLI bindings and eligible HTTPS or managed stdio MCPs, use temporary activation on install without modifying the Profile. Across conversations, inspect with experimentId exposes only its user-saved version public spec and recorded build states; other versions and private history remain restricted to the owner. Use run_task on that saved version, or start_optimization to create a separate experiment in the current conversation without changing original ownership. For tasks, reuse or build a preset, run_task first and finish with the actual delivery. Apply taskReview to the delivery when present. Only publish at the user’s request. Only for agent improvement or a benchmark with RSI enabled by the runtime, create mode optimize or start_optimization with a frozen contract. Never invent evaluation requirements or scores. install/evaluate/run_task may take minutes. Recover unknown outcomes by inspect/runId or the same requestId; never silently replay.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['action'], properties: {
        action: { type: 'string', enum: ['create', 'inspect', 'stage', 'install', 'preflight', 'evaluate', 'publish', 'reconcile', 'memory', 'run_task', 'feedback', 'start_optimization', 'diagnose'] },
        detail: {type:'string',enum:['full'],description:'inspect only. Omit for a decision summary. Use full with experimentId when source details are needed.'},
        samples: {type:'array',items:{type:'object',required:['name','args'],additionalProperties:false,properties:{name:{type:'string',description:'Exact registered tool name from the installed preset, NOT a test-case label. Repeat the same tool name for normal/empty/error cases.'},args:{type:'object'},output:{}}},description:'preflight only, after installation. Representative normal/empty/error inputs and optional JSON output samples (object, array, scalar or null), checked against the actual mounted Harness schemas. Unsupported input constraints remain unvalidated; tool bodies and paid APIs are not executed.'},
        mode: { type: 'string', enum: ['build', 'optimize'], description: 'create only. Use build (default) to assemble capabilities for a user task, including when asked to check or improve its answer. Install, then run_task. Use optimize only to compare agent versions on an independent benchmark when the runtime enables RSI. The switch alone does not request a version comparison.' },
        componentDecisions: {type:'array',items:{type:'object',required:['entryId','reason'],additionalProperties:false,properties:{entryId:{type:'string'},reason:{type:'string'}}},description:'create/stage: explain relevant prepared or discovered components not selected. If a needed binding is missing, inspect lists preparedComponents; put each selected receipt in spec.skills, spec.clis or spec.mcps. Use spec.bindings for explicit native plugin associations.'},
        experimentId: { type: 'string', description:'Required for run_task, install, stage, preflight, evaluate, diagnose, reconcile, publish and start_optimization. Copy the experimentId from the selected agent receipt.' },
        versionId: { type: 'string', description:'Required for install. Copy both experimentId and versionId from the same receipt for version-specific actions.' }, expectedParentVersionId:{type:'string',description:'stage: require this comparison parent'}, page: { type: 'integer' },designId:{type:'string',description:'inspect: read this conversation independent evaluation design status without private answers. Never change requestId to replay an incomplete design.'},
        evaluationBrief:{type:'string',description:'start_optimization or create(mode="optimize"): benchmark optimization path when no explicit contractFile is supplied. Public task scope/coverage and output requirements, without gold answers. Omit contract/contractFile and provide stable requestId. Under default evaluationSource="auto", backend first checks non-overlapping train/valid tasks in local/built-in validation pools (zero LLM design cost), then controlled public-DB grounding for live-API domains, and finally falls back to the native output-only Evaluator. Results expose public tasks/scores only; humans retain full diagnostics.'},
        evaluationSource:{type:'string',enum:['auto','pool','web-grounded','design'],description:'Optional benchmark source selector for evaluationBrief on start_optimization or create(mode="optimize"). auto (default): train/valid validation pool replay -> controlled public-DB grounding (live-API agents) -> blind Evaluator design. pool: require train/valid pool match. web-grounded: fetch a non-user public DB record from allowlisted APIs. design: force independent Evaluator design.'},
        validationPoolPath:{type:'string',description:'Optional path to a user-supplied train/valid validation pool JSON or JSONL file (<=2 MiB, strictly rejecting test/held-out filenames or splits) read via native FS for benchmark replay.'},
        contractFile:{type:'string',description:'start_optimization or create(mode="optimize"): existing private UTF-8 JSON RSI v3 benchmark contract, at most 1 MiB, read by the backend through native Agent FS. Choose exactly one of contractFile, contract or evaluationBrief; omit evaluationSettings because the imported contract is frozen. Supply a stable requestId and preferably contractFileSha256. Do not read, transcribe or redesign private answers. Backend validates/calibrates the supplied scorer and records source/size/SHA-256; only public tasks/settings and the receipt are returned. No model call or arbitrary evaluator code is executed. Reuse the same requestId to recover the frozen import without rereading; failed/incomplete receipts need human inspection before another explicit attempt.'},
        contractFileSha256:{type:'string',description:'Optional recommended expected SHA-256 of the exact contractFile bytes: exactly 64 hexadecimal characters. Backend verifies the format and bytes; a mismatch fails before creating an experiment. Cannot be used without contractFile.'},
        evaluationSettings:{type:'object',additionalProperties:false,properties:{maxRounds:{oneOf:[{type:'integer'},{type:'null'}]},patience:{type:'integer'},timeoutMs:{oneOf:[{type:'integer'},{type:'null'}]},repetitions:{type:'integer'},qualityFloor:{oneOf:[{type:'number'},{type:'null'}]},allowedChanges:{type:'array',items:{type:'string',enum:['prompts','domain-resources','runtime-controls']}},minGain:{type:'number'},acceptancePolicy:{type:'string',enum:['quality-first','pareto']}},description:'Omit maxRounds. The workbench toggle or structured benchmark configuration controls the limit (default 1). Independent design settings: timeoutMs per execution 1000–3600000 (default 180000) or explicit null for no creator timer. Missing means default, null means the user selected unlimited; never substitute one for the other. patience stays finite (default1; 1–20 independently of the round cap) and manual cancellation remains supported. External-service authorization expiry, native tool/provider limits and explicit runtime budgets remain separate; unlimited never grants external cost permission. Repetitions 2–5(default2), qualityFloor null (no absolute floor) or 0–1; new independent designs default null, minGain 0–1(default .01). allowedChanges is an optional nonempty unique subset of prompts/domain-resources/runtime-controls; omit for automatic scope, acceptancePolicy quality-first by default. Valid quality gains may use more time/tokens; equal quality retains resource checks. Use the injected settings; the Evaluator cannot override them. Existing frozen contracts are not migrated.'},
        requestId: { type: 'string', description: 'Required stable idempotency key for run_task, diagnose, and evaluationBrief/contractFile calls on start_optimization or create(mode="optimize"). Reuse the SAME key to recover its receipt. diagnose never replays an existing attempt/task scope with another key.' },
        attemptId:{type:'string',description:'diagnose: completed RSI v2 baseline or paired attempt id from evaluate. Uses one separate native tool-free model review of public Target trajectory metadata and output; never changes scores or acceptance.'},
        taskId:{type:'string',description:'diagnose: optional explicit task scope for a large cohort. Keeps original task/call reference indices. This is partial coverage, not a whole-cohort review.'},
        diagnosisId:{type:'string',description:'stage: optional completed public trajectory diagnosis motivating this bounded revision. Must belong to this experiment/current accepted version/contract. Its suggested family is advisory; actual diffs and frozen allowedChanges determine the permitted changes. Motivation is not measured improvement.'},
        authorizationRequestId:{type:'string',description:'Resume the exact task/evaluation after the human approved its in-conversation service card. Supply action and this reference; the Host restores the frozen original request. This field cannot approve services, enlarge limits or save an agent.'},
        runId: { type: 'string', description: 'inspect or feedback: task run id returned by run_task' },
        sourceRunId: { type: 'string', description: 'stage: link revision to a task receipt/feedback. run_task: reuse that run exact input and material snapshots on the selected version, omitting task and priorRunId; previous output is not injected. Explicit rerun, not paired improvement proof.' },
        priorRunId: { type: 'string', description: 'run_task follow-up: the same version and conversation. Continue a settled task or correct a documented delivery gap. Use task.input for the targeted correction. Previous input, output and verified requirements are context. Never replay prior side effects.' },
        task: { type: 'object', additionalProperties: false, required: ['input'], properties: {
          input: { type: 'string' },
          calculations:{...calculationSchema,description:'Optional public arithmetic checks on final JSON fields. Use original task operands or transferred numeric columns only. Never derive operands from guesses, expected results or benchmark checks. Inspect answerCheck.calculations separately from structure.'},
          delivery: {type:'object',additionalProperties:false,required:['format','requiredFields'],properties:{
            format:{type:'string',enum:['json']},requiredFields:{type:'array',minItems:1,maxItems:64,uniqueItems:true,items:{type:'string',minLength:1,maxLength:80}},
          },description:'For JSON object delivery, specify all originally required keys. Frozen requirements also apply. Check answerCheck before claiming completion.'},
          requirements: { type: 'array', items: { type: 'string' }, description: 'Concise checklist of exact user-stated deliverable requirements (output path, required table columns/fields, precision, disclaimers, exclusions) copied verbatim without altering structure; passed to the child and echoed in handoff for item-by-item coverage verification.' },
          files: { type: 'object', additionalProperties: true, description: 'Text files keyed by safe relative path; every value must be a string.' },
          attachments: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['path', 'name'], properties: {
            path: { type: 'string', description: 'Source path accessible through the parent Agent native filesystem.' },
            name: { type: 'string', description: 'Relative destination inside the task directory, e.g. materials/scan.png.' },
            sha256: { type: 'string', description: 'Optional expected content hash.' },
          } }, description: 'Explicit file transfer, max 32 MiB per file and 100 MiB total. Follow-ups inherit unchanged input snapshots; same-name inputs replace prior inputs.' },
        } },
        feedback: { type: 'string', description: 'User task feedback, not a score or authorization to save. Record before proposing an improvement.' },
        intervention: { type: 'string', enum: ['auto', 'instructions', 'tools', 'composition', 'runtime', 'output'], description: 'stage defaults to auto: derive changed families from the diff and allow necessary joint repairs. Explicit legacy kinds retain their narrower field restriction. output requires an unchanged spec and concrete repair; never mix output repair with Agent changes.' }, repair: { type: 'string' },
        proposal:{type:'object',additionalProperties:false,required:['hypothesis','changeSummary','expectedEffect'],properties:{hypothesis:{type:'string'},changeSummary:{type:'string'},expectedEffect:{type:'string'}},description:'RSI v2 stage: one bounded, falsifiable hypothesis, exact change, expected result. Known-field scope and model freeze are code-enforced. Shared implementations receive semantic screening by the existing Critic; this is not arbitrary-code isolation. A joint repair must explain the necessity of each changed component, and only its combined effect can be measured. A review is not an improvement result.'},
        instructionsPatch:{oneOf:[{type:'object',additionalProperties:false,required:['oldString','newString'],properties:{oldString:{type:'string'},newString:{type:'string'}}},{type:'array',items:{type:'object',additionalProperties:false,required:['oldString','newString'],properties:{oldString:{type:'string'},newString:{type:'string'}}}}],description:'stage only (with an existing parent): apply exact unique string replacement(s) to parent instructions while inheriting all unchanged parent spec fields and immutable bundle files. Prevents full-prompt re-transcription drift and avoids re-passing unchanged sourceFiles.'},
        sourceFiles: {type: 'object', additionalProperties: true, description: 'create/stage: map bundle relative paths to existing source paths, e.g. {"index.js":"agent/index.js","imaging.mjs":"agent/imaging.mjs"}. Pass at top level (not inside spec). On stage, unchanged parent bundle files are automatically inherited unless replaced here or via spec.files.'},
        contract: { type: 'object', description: 'Build: optional {name,timeoutMs?:number|null,paidServices?:string[],maxRounds?:number|null,patience?:1}; no tasks/evaluator. Ordinary trials have no Creator deadline by default. Set a build timeout only when the user requests a hard limit. For JSON object delivery use contract.delivery:{format:"json",requiredFields:[...]} with public field names. To reject fenced benchmark JSON set evaluation.strictJson=true on v3 JSON checks. For a supplied benchmark optimize/start_optimization: {name,tasks:[{id,input,files?:{relativePath:text},attachments?:[{path,name,sha256?}],outputFile?:relativePath,checks:[{type:contains|equals|json-equals|min-length|json-field-equals|json-number,value,path?:JSONPointer,absoluteTolerance?:number,relativeTolerance?:number,required?:boolean}],calibration?:[{output:string,valid:boolean,quality:number}]}],evaluation:{protocol:"rsi-v2",mode:checks|rubric,rubric?,repetitions?:1,qualityFloor?:number|null,minGain?:0.01},maxRounds?:number|null,patience?:1,timeoutMs?:180000,paidServices?:string[]}. For build or comparison contracts, explicit maxRounds:null and timeoutMs:null mean user-selected unlimited; omissions retain defaults. No-improvement stopping/manual cancellation and external authorization still apply. For NEW comparisons use protocol:"rsi-v3", repetitions:2..5. Checks use role:"quality" for normal answers or role:"gate" for explicit hard constraints; omit required. Wrong well-formed quality answers stay valid. Rubric v3 adds evaluation.criteria:[{id,role,description}] and evaluation.calibration:[{taskId,output,expected:[{id,passed}]}], 2-8 private known correct/incorrect examples. The actual reviewer must pass calibration before Target calls; criteria have quoted evidence and code-computed totals. Existing v2 contracts keep their old semantics. Prefer independent evaluationBrief instead of authoring your own gold. RSI v2 checks require positive/negative calibration, exact typed required answers and stage.proposal; rubric uses a separate private reviewer. Each Case×Run is isolated and complete on both branches. Declared outputFile is read and hashed as final UTF-8 bytes; missing artifacts/reviewer failures are inconclusive, not low Target scores. Presence checks only test formatting. Legacy contracts remain readable; never rewrite historical scores. contract.allowedChanges optionally freezes a nonempty unique subset of prompts/domain-resources/runtime-controls (omit for automatic scope). Historical omitted qualityFloor retains .8; explicitly null disables only the absolute floor. Candidate changes cannot widen the frozen scope. Copied source stays unchanged; manual contracts create no model calls until evaluate. Materials are frozen through native FS (100 MiB cohort). Full quality is not a stop reason: preserve quality while improving resources. publish always requires the human Save click.' },
        spec: { type: 'object', description: 'For common file work omit tools to select the built-in file and search plugins, or pass tools:[] for text only. Every preset with non-empty tools automatically mounts in-process med_calc (and med_http_query when "web" is included), so deterministic computation and public GraphQL/REST POST queries work without Shell; reserve "shell" for non-Windows, explicit danger-full-access, or user-requested interactive CLI presets. Author a $bundle plugin when a separate reusable domain tool or artifactChecks verifier is required. Executable composition: {name,instructions,tools?:string[],toolConfigs?:{nativePluginPackage:config},entries?:object[],skills?:[{entryId,operationId}],clis?:[{entryId,operationId}],mcps?:[{entryId,operationId}],bindings?:[{entryId,plugin,tools:string[],purpose}],files?:{relativePath:literalSource},dependencies?:{package:exactVersion},customPlugins?:[{name,phase:agent|host,config}],composition?:{agent:NativeCordisEntry[],host:NativeCordisEntry[]},runtime?:{agentOptions?:{provider,model,reasoningEffort,maxTokens},activationProvider?:string,maxDepth?:integer,budget?:{maxModelCalls,maxTotalTokens}},externalServices?:[{label,tools:string[]}],artifactChecks?:[{tool,pathField,passField,requiredCriteria?:string[]}]}. The built-in names files, file-search, web, shell and todo are resolved automatically in tools and toolConfigs. Full native module IDs remain valid. externalServices binds custom paid/unknown service labels to exact registered tool names; match contract.paidServices labels, keep local tools out, never mark a service free to bypass confirmation. Native web/MCP use trusted mappings; legacy unbound paid custom declarations require broader dispatch consent. Counts are tool dispatches, not inner HTTP calls or monetary caps. Prefer sourceFiles for existing modules. skills imports verified downloaded files. clis imports prepared local CLI bindings as preset tools taking argv string arrays. mcps imports verified local preparation receipts; native clients are Agent scoped, actual names mapped automatically, dependencies remain local and business use unverified. Bindings declare custom/native implementation names. Agent $bundle tools can import taskContext(ctx,exec) from ./creator-context.mjs; inject fs/workingDirectory, use native policy and resolve output paths in task cwd, never process.cwd(). A file checker takes a pathField argument, reads the final task file with task.readArtifact(path), and renders JSON with artifactSha256 and passField. Historical inputField checks still accept exact text. Each requiredCriteria id must appear exactly once in JSON checks:[{id,passed:boolean}], and all must pass even if overall ok is true. Native composition accepts nested cordis:group/isolate and any resolvable native plugin module; inspect current Host schemas first. $bundle/subpath resolves files[subpath.mjs/js]. Runtime output caps and model options use native AgentOptions; budgets stop between direct model requests using reported usage, exclude descendant/external-tool costs and can overshoot by one request. Loop, compaction and memory belong to native plugins, not invented preset fields. Build may select model routes; comparisons freeze the route and permit output-cap changes only in runtime interventions. Host installation uses native plugin_manager approval; Host changes need an isolated comparison backend.' },
      },
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => {
        const task = value?.evidenceLevel === 'task-execution-not-comparative-evaluation'
        const receipt = task ? {handoff:taskFileHandoff(value), ...value,
          ...(Array.isArray(value.run?.output) ? {run:{...value.run, output:value.run.output.filter(block => block?.type !== 'reasoning')}} : {})} : value
        return [{type:'text', text:JSON.stringify(projectCreatorReceiptForModel(modelReceipt(_args, receipt)))}]
      },
      presentationMeta: (args, value) => ({
        ok: !['failed','attention-required'].includes(value?.status) && !value?.error,
        action: args?.action ?? null,
        status: value?.status ?? value?.run?.status ?? null,
        experimentId: value?.experimentId ?? args?.experimentId ?? null,
        versionId: value?.version?.id ?? value?.currentVersionId ?? args?.versionId ?? null,
        runId: value?.id ?? args?.runId ?? null,
      }),
    },
    presentCall: args => ({
      card: 'generic',
      label: args?.action ? `medical_creator · ${args.action}` : 'medical_creator',
    }),
    presentResult: (args, result) => {
      const m = result?.meta
      return {
        card: 'generic',
        label: m?.status ? `${args?.action || 'creator'}: ${m.status}` : (args?.action || 'medical_creator'),
      }
    },
    // Per-execution deadlines belong to the frozen contract; omit the former
    // one-hour wrapper timer so explicit unlimited trials can be cancelled by
    // the native caller without a hidden creator-wide deadline.
    isConcurrencySafe: () => false,
    execute: async (args, exec) => normalizeToolJson(await service.execute(args, {...execution(exec), workbenchCall:true})),
  }
}

// Successful prompt-only calls have no artifact handoff. Preserve failures and
// detail requests in full, and retain the decision and both sides of every pair.
function renderBenchmark(creator, args, value) {
  const normal = () => creator.output.render(args,value)
  let receipt
  if (args.action === 'inspect' && !args.detail && !args.versionId && !args.runId &&
      value.currentVersionId && value.operation?.status === 'completed' && !value.busy &&
      ['max-rounds','ready'].includes(value.status) && Array.isArray(value.versions)) {
    receipt = {...pick(value,['id','status','currentVersionId','stopReason','delivery','activeParent','recovery']),
      versions:value.versions.map(v=>pick(v,['id','status','application'])),
      next:'Use versionId for its spec or detail=full for all public evidence.'}
  } else if (value.attempt?.candidateSummary?.complete && value.attempt.candidateSummary.valid &&
      (!value.attempt.parentId || value.attempt.parentSummary?.valid) &&
      ['baseline','accepted','rejected'].includes(value.attempt.decision?.outcome) &&
      !value.installed?.warnings?.length) {
    const a = compactAttempt(value.attempt)
    a.decision = pick(a.decision,['outcome','reason','modelStage','acceptancePolicy'])
    receipt = {...pick(value,['experimentId','status','currentVersionId','stopReason','contract','next','activeParent','recovery']),
      installed:pick(value.installed,['id','status','application','preflight','reusedBaseline','reusedCandidate']),attempt:a}
  } else if (args.action === 'run_task' && value.status === 'completed' &&
      value.answerCheck?.status === 'structure-verified' && !value.requiresReconciliation &&
      !value.run?.toolCalls?.length && !value.diagnostics?.artifacts?.length &&
      !value.diagnostics?.bindings?.length && Array.isArray(value.run?.output)) {
    receipt = {...pick(value,['id','status','versionId','answerCheck']),
      output:value.run.output.filter(block=>block.type==='text')}
  } else return normal()
  return [{type:'text',text:JSON.stringify(projectCreatorReceiptForModel(receipt))}]
}

// A smaller view of the same creator. Only the authenticated runner can enable
// this workflow. The model still authors each intervention and receives the
// original public evaluation evidence before it chooses another candidate.
export function promptBenchmarkTool(creator, service) {
  const p = creator.parameters.properties
  const str = {type:'string'}
  const properties = {
    action:{type:'string',enum:['create','stage','inspect','reconcile','resume','diagnose','run_task']},
    experimentId:str, versionId:str, expectedParentVersionId:str, requestId:str, runId:str, detail:p.detail,
    mode:{type:'string',enum:['optimize']}, contractFile:str, contractFileSha256:str,
    spec:{type:'object',additionalProperties:false,required:['instructions'],properties:{
      name:str, instructions:str, tools:{type:'array',maxItems:0,items:str},
    }},
    intervention:{type:'string',enum:['instructions']},
    proposal:p.proposal, instructionsPatch:p.instructionsPatch,
    attemptId:p.attemptId, taskId:p.taskId, diagnosisId:p.diagnosisId,
    task:{type:'object',additionalProperties:false,required:['input'],
      properties:pick(p.task.properties,['input','delivery','calculations','requirements'])},
  }
  return {
    ...creator, name:'medical_creator_rsi',
    output:{...creator.output,render:(args,value)=>renderBenchmark(creator,args,value)},
    description:'Prompt-only RSI. create(mode=optimize,requestId,contractFile,contractFileSha256,spec:{name,instructions,tools:[]}) measures the baseline. stage(experimentId,expectedParentVersionId,proposal,spec:{instructions} OR instructionsPatch) measures one candidate against the incumbent. Both use temporary native presets when eligible, preflight and evaluate automatically. Only a user save installs a temporary winner. Never replay uncertain operations. inspect(experimentId) gives activeParent and recovery. Only if directed, use reconcile(experimentId,versionId) to check an unknown outcome or resume(experimentId,versionId) for the missing step. Optional diagnose(experimentId,attemptId,requestId) reviews a trajectory. run_task(experimentId,versionId,requestId,task:{input}) delivers once on the winner.',
    parameters:{...creator.parameters,properties},
    async execute(args, exec) {
      const session = exec.agent.session
      const run = service.benchmarkRuns.active(session, service.ctx)
      const check = () => {
        exec.signal?.throwIfAborted()
        if (!run?.promptOnly || service.benchmarkRuns.active(session, service.ctx) !== run) {
          throw new Error('Inactive prompt-only benchmark')
        }
      }
      check()
      if (!properties.action.enum.includes(args.action) || Object.keys(args).some(k=>!Object.hasOwn(properties,k)) ||
          Object.keys(args.spec ?? {}).some(k=>!Object.hasOwn(properties.spec.properties,k)) ||
          Object.keys(args.task ?? {}).some(k=>!Object.hasOwn(properties.task.properties,k))) {
        throw new Error('Unsupported prompt-only benchmark arguments')
      }
      if (args.action === 'create') {
        if (args.mode !== 'optimize' || !args.contractFile || !args.contractFileSha256 ||
            !Array.isArray(args.spec?.tools) || args.spec.tools.length) {
          throw new Error('Use optimize, a frozen contractFile with SHA-256 and explicit tools:[]')
        }
        if (run.experimentId) throw new Error('Benchmark already created. Inspect ' + run.experimentId)
      } else {
        if (!run.experimentId || args.experimentId !== run.experimentId) throw new Error('Use the current benchmark experimentId')
        if (args.action === 'inspect') {
          const view = await creator.execute(args,exec)
          if (view.id === run.experimentId && view.recovery && view.recovery.opState !== 'running' && run.opState !== 'running') {
            run.opState = view.recovery.opState
            run.inspected = view.recovery
          }
          return view
        }
        if (['reconcile','resume'].includes(args.action)) {
          if (run.opState === 'running' || !args.versionId ||
              Object.keys(args).some(k=>!['action','experimentId','versionId'].includes(k))) throw new Error('Inspect the interrupted version first')
          const e = service.store.get(run.experimentId)
          const recovery = service.promptRecovery(e)
          if (e.ownerSessionId !== session.id || e.optimizationRequest?.runId !== run.runId ||
              !e.optimizationRequest?.promptOnly || recovery.versionId !== args.versionId || run.inspected?.versionId !== args.versionId ||
              recovery.operationId !== run.inspected.operationId || recovery.next !== run.inspected.next ||
              !(args.action === 'resume' ? recovery.next.startsWith('resume-') : recovery.next === 'reconcile')) {
            throw new Error('Inspect the current operation before recovery. Do not replay.')
          }
          run.inspected = undefined
          run.opState = 'running'
          try {
            if (args.action === 'reconcile') {
              const result = await creator.execute(args,exec)
              return {...result,next:'Inspect the reconciled version before continuing.'}
            }
            return await measure({experimentId:e.id,version:{id:args.versionId}},
              recovery.next === 'resume-evaluate' ? e.versions.at(-1) : null)
          } finally {
            // Reconciliation alone never grants replay. Inspect the new journal first.
            if (run.opState === 'running') run.opState = 'outcome-unknown'
          }
        }
        if (run.opState === 'running' || run.opState === 'outcome-unknown') throw new Error('Inspect or reconcile before continuing')
        if (args.action !== 'stage') return creator.execute(args,exec)
        if (service.promptRecovery(service.store.get(run.experimentId)).next !== 'stage') {
          throw new Error('Inspect the current version before staging a fresh candidate')
        }
        if ((args.intervention ?? 'instructions') !== 'instructions' ||
            (args.spec?.name !== undefined && args.spec.name !== run.baselineName) ||
            (args.spec?.tools !== undefined && (!Array.isArray(args.spec.tools) || args.spec.tools.length))) {
          throw new Error('Change only instructions')
        }
        if (args.spec) args = {...args,spec:{instructions:args.spec.instructions}}
      }
      if (run.opState === 'running' || run.opState === 'outcome-unknown') throw new Error('Previous operation incomplete. Inspect before proceeding, do not replay.')
      run.opState = 'running'
      run.inspected = undefined
      let staged
      try {
        staged = await creator.execute(args,exec)
      } catch (error) {
        run.opState = 'failed-retryable' // No installation dispatched. Import journal still applies.
        throw error
      }
      if (staged.experimentId) run.experimentId = staged.experimentId
      if (args.action === 'create') run.baselineName = args.spec.name
      if (staged.recovered || !staged.experimentId || !staged.version?.id || staged.next !== 'install') {
        run.opState = 'outcome-unknown'
        return {...staged,next:'Inspect only. No automatic installation or measurement on recovery.'}
      }
      return measure(staged)

      async function measure(staged, installed) {
        const ids = {experimentId:staged.experimentId,versionId:staged.version.id}
        let version, result
        try {
          check()
          version = installed ?? await creator.execute({action:'install',...ids},exec)
          if (version.id !== ids.versionId || version.status !== 'ready' || !['applied','temporary'].includes(version.application) ||
              version.activation?.status !== 'passed' || version.preflight?.status !== 'passed') {
            run.opState = 'outcome-unknown'
            return {...ids,status:version.status,version,next:'Installation or preflight incomplete. Inspect, do not replay.'}
          }
          check()
          result = await creator.execute({action:'evaluate',...ids},exec)
          run.opState = 'idle'
        } catch (error) {
          run.opState = error.operationPerformed === false && error.stage === 'pre-dispatch' ? 'failed-retryable' : 'outcome-unknown'
          throw error
        }
        const incomplete = result.stopReason === 'measurement-incomplete' && !result.currentVersionId
        return {...result,installed:{...compactVersion(version),...pick(version.installReceipt,['reusedBaseline','reusedCandidate'])},
          ...(staged.contract ? {contract:staged.contract} : {}),
          ...(incomplete ? {next:'STOP. No measurable baseline or deliverable version. Report the incomplete measurement now. Do not stage, replay or deliver.'} : {})}
      }
    },
  }
}

export function registerCreatorTools(ctx, service, ecosystem, {assertLive, signal} = {}) {
  const off = []
  const execution = exec => {
    assertLive?.()
    const signals = [signal, exec?.signal].filter(Boolean)
    const fused = signals.length > 1 ? AbortSignal.any(signals) : signals[0]
    fused?.throwIfAborted()
    return scopedExecution(ctx, {...exec, signal: fused})
  }
  off.push(ctx.tools.register(buildCreatorToolDefinition(service, ecosystem, execution)))
  off.push(registerMedCliTool(ctx, ecosystem, execution))
  return () => off.reverse().forEach(dispose => dispose())
}

export function registerMedCliTool(ctx, ecosystem, execution, options) {
  if (!ecosystem) return () => {}
  return registerTool(ctx.tools, {
    name: 'med_cli',
    description: 'Use SageMed CLI for search, targeted inspect, neighbors, create (draft/review/revise/build/history), metaharness edit and metaharness install. Begin with mounted capabilities. Reuse preparedBinding directly. For an unprepared third-party Entry, install --dry-run returns its adapter, configuration and audit coverage together. Inspect only a question that still matters. Use the medical-create skill for bindings, installation jobs and recovery, and sagemed-component-authoring for draft creation and admission. Completed CLI preparations also return cliSnapshot.launcherPath for Hosts with command execution permission. External research follows native approval.',
    parameters: { type: 'object', additionalProperties: false, properties: {
       args: { type: 'array', items: { type: 'string' }, description: 'Pass an argument array. Search returns up to 10 candidates and supports --type and search --cursor TOKEN. Bind a selected preparedBinding without another dry-run or source scan. Use install --dry-run for a new preparation. Use inspect --section interfaces or audit when details still matter. A no-static-contract receipt stays valid for the same snapshot. Normal neighbors pages return next; continue the same query with --next and its serialized JSON.' },
       view: { type: 'string', enum: ['full'], description: 'Optional raw detail for inspect on one selected Entry only. Use the search cursor to review more candidates.' },
      research: { type: 'boolean', description: 'create draft or revise only; enable configured external research with native approval. New ordinary queries default offline. Saved service URLs, paper model calls and production/admission have separately classified effects and cannot be made offline by this flag; use create review or create history for read-only inspection.' },
      job: {type:'object',additionalProperties:false,required:['action'],properties:{action:{type:'string',enum:['list','status','recover','retry','cancel']},id:{type:'string'},waitMs:{type:'integer',description:'Optional wait budget in ms (0..60000, default 15000) for action:"status". Prefer native job_output(wait:true) when nativeJobId is returned.'}},description:'Installation controls. Omit args. Disjoint component installs may run concurrently (up to 4). When nativeJobId is returned, DSH delivers completion notices automatically and supports job_output(wait:true) — never use Shell sleep.'},
    } },
     output: {
       schema: { type: 'object' },
       render: (_args, value) => [{ type: 'text', text: JSON.stringify(projectMedCliForModel(value)) }],
       presentationMeta: (args, value) => ({
         ok: value?.status !== 'failed' && !value?.error,
         status: value?.status ?? value?.data?.status ?? null,
         entryId: value?.data?.entryId ?? value?.data?.skillSnapshot?.entryId ?? value?.data?.mcpSnapshot?.entryId ?? value?.data?.cliSnapshot?.entryId ?? (Array.isArray(args?.args) ? args.args.find(a => /^(?:skill|mcp|cli):/.test(String(a))) ?? null : null),
         operationId: value?.operationId ?? value?.data?.operationId ?? null,
         nativeJobId: value?.nativeJobId ?? null,
       }),
     },
     presentCall: args => ({
       card: 'generic',
       label: args?.job ? `med_cli job · ${args.job.action}` : `med_cli ${Array.isArray(args?.args) ? args.args.slice(0, 2).join(' ') : ''}`.trim(),
     }),
     presentResult: (_args, result) => ({
       card: 'generic',
       label: result?.meta?.entryId ? `${result.meta.entryId} · ${result.meta.status || 'ok'}` : (result?.meta?.status || 'med_cli'),
     }),
     timeoutMs: ecosystem.cliToolTimeoutMs,
     isConcurrencySafe(args) {
       // Discovery owns no installation, approval or mutable inventory.
       // Validate the exact command with the same parser as dispatch.
       try {
         const plan=planCli(args)
         return !plan.mutation && !plan.research && ['search','inspect','neighbors'].includes(plan.argv[0])
       } catch { return false }
     },
    execute: async (args, exec) => normalizeToolJson(await ecosystem.executeTool(args, execution(exec))),
  }, options)
}

export function scopedExecution(ctx, exec) {
  const nativeJobs = typeof ctx?.get === 'function' ? ctx.get('jobs') : ctx?.jobs
  const hasNativeFs = Boolean(ctx?.fs?.resolve && ctx?.fs?.stat && ctx?.fs?.readBytes && ctx?.workingDirectory?.ensure)
  return { ...exec, ...(typeof nativeJobs?.start === 'function' ? { nativeJobs } : {}), readMaterial: async (requestedPath, limit) => {
    if (!hasNativeFs) throw new Error('Native Agent filesystem unavailable for attachment transfer')
    const cwd = await ctx.workingDirectory.ensure(exec.agent, exec.signal)
    const target = await ctx.fs.resolve(requestedPath, { cwd, signal: exec.signal })
    const info = await ctx.fs.stat(target, exec.signal)
    if (info?.type !== 'file') throw new Error('Attachment is missing or not a regular file: ' + requestedPath)
    if (typeof info.size === 'number' && info.size > limit) throw new Error('Attachment exceeds byte limit')
    // Request one extra byte so a provider's capped read cannot silently turn
    // an oversize input into a complete-looking truncated attachment.
    const bytes = await ctx.fs.readBytes(target, exec.signal, limit + 1)
    if (bytes.byteLength > limit) throw new Error('Attachment exceeds byte limit')
    if (typeof info.size === 'number' && info.size !== bytes.byteLength) throw new Error('Attachment size changed or read was incomplete; retry after the file is stable')
    return bytes
  }, ...(hasNativeFs && typeof ctx?.fs?.listDir === 'function' ? { readSessionValidationPoolFiles: async limit => {
    const cwd = await ctx.workingDirectory.ensure(exec.agent, exec.signal)
    if (!cwd) return { cwd: null, files: [] }
    let dirTarget
    try {
      dirTarget = await ctx.fs.resolve('validation-pool', { cwd, signal: exec.signal })
    } catch {
      return { cwd, files: [] }
    }
    let dirInfo
    try {
      dirInfo = await ctx.fs.stat(dirTarget, exec.signal)
    } catch {
      return { cwd, files: [] }
    }
    if (dirInfo?.type !== 'directory') return { cwd, files: [] }
    let listed
    try {
      listed = await ctx.fs.listDir(dirTarget, exec.signal)
    } catch {
      return { cwd, files: [] }
    }
    const files = []
    for (const entry of [...(listed ?? [])].sort((a, b) => String(a.name ?? '').localeCompare(String(b.name ?? '')))) {
      if (entry?.type !== 'file' || typeof entry.name !== 'string') continue
      if (/[\x00-\x1f/\\]/.test(entry.name) || !/\.(json|jsonl)$/i.test(entry.name)) continue
      if (typeof entry.size === 'number' && entry.size > limit) continue
      try {
        const bytes = await ctx.fs.readBytes(entry.target, exec.signal, limit + 1)
        if (!bytes || bytes.byteLength > limit) continue
        files.push({ name: entry.name, bytes: Buffer.from(bytes) })
      } catch {
        // Respect native FS permission denial per file; never fall back to host fs.
      }
    }
    return { cwd, files }
  } } : {}) }
}

