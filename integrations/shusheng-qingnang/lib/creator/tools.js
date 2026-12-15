import {normalizeToolJson} from './tool-json.js'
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

export function registerCreatorTools(ctx, service, ecosystem, {assertLive, signal} = {}) {
  const off = []
  const execution = exec => {
    assertLive?.()
    const signals = [signal, exec?.signal].filter(Boolean)
    const fused = signals.length > 1 ? AbortSignal.any(signals) : signals[0]
    fused?.throwIfAborted()
    return scopedExecution(ctx, {...exec, signal: fused})
  }
  off.push(ctx.tools.register({
    name: 'medical_creator',
    description: 'Build/install usable medical Presets and execute tasks. Reuse ready ecosystem components first (discover via med_cli search/neighbors and prepare via metaharness install into spec.skills, spec.mcps, or spec.clis, both when creating agents and when assembling a preset to execute a biomedical task), reserving custom $bundle code for genuine reusable domain gaps and artifactChecks verifiers. Every non-empty-tool preset automatically mounts built-in in-process med_calc (isolated V8 deterministic scientific calculator, no shell needed) and, when "web" (@deepseek-ai/dsh-tool-web) is selected, med_http_query (public read-only GET/POST REST/GraphQL API client). For purely local provided-file formatting, create with spec:{name,instructions}. Omitting tools mounts the built-in file and search plugins. Omit "shell" (dsh-tool-pwsh) in Windows confined subagents unless running under explicit danger-full-access or explicitly requested for an interactive CLI preset. For a specific runtime gap, read the install/preflight receipt and use cordis_inspect_list/query before inspecting source. Use the returned IDs to install and try. Run user tasks and return results here. publish REQUESTS a user Save confirmation for an installed version, even if unevaluated. Across conversations, inspect with experimentId exposes only its user-saved version public spec and recorded build states; other versions and private history remain restricted to the owner. Use run_task on that saved version, or start_optimization to create a separate experiment in the current conversation without changing original ownership. Only when the user requests comparative optimization, create mode optimize or start_optimization with a frozen contract. Never invent evaluation requirements or scores. install/evaluate/run_task may take minutes. Recover unknown outcomes by inspect/runId or the same requestId; never silently replay.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['action'], properties: {
        action: { type: 'string', enum: ['create', 'inspect', 'stage', 'install', 'preflight', 'evaluate', 'publish', 'reconcile', 'memory', 'run_task', 'feedback', 'start_optimization', 'diagnose'] },
        samples: {type:'array',items:{type:'object',required:['name','args'],additionalProperties:false,properties:{name:{type:'string',description:'Exact registered tool name from the installed preset, NOT a test-case label. Repeat the same tool name for normal/empty/error cases.'},args:{type:'object'},output:{}}},description:'preflight only, after installation. Representative normal/empty/error inputs and optional JSON output samples (object, array, scalar or null), checked against the actual mounted Harness schemas. Unsupported input constraints remain unvalidated; tool bodies and paid APIs are not executed.'},
        mode: { type: 'string', enum: ['build', 'optimize'], description: 'create only. Default build: generate, install, try, request saving; no benchmark needed. optimize: one-shot JIT assembly straight into RSI comparative optimization using evaluationBrief (+ requestId + optional evaluationSettings), contractFile (+ requestId + optional contractFileSha256), or an explicit contract.' },
        componentDecisions: {type:'array',items:{type:'object',required:['entryId','reason'],additionalProperties:false,properties:{entryId:{type:'string'},reason:{type:'string'}}},description:'create/stage: explain relevant prepared or discovered components not selected. If a needed binding is missing, inspect lists preparedComponents; put each selected receipt in spec.skills, spec.clis or spec.mcps. Use spec.bindings for explicit native plugin associations.'},
        experimentId: { type: 'string' }, versionId: { type: 'string' }, page: { type: 'integer' },designId:{type:'string',description:'inspect: read this conversation independent evaluation design status without private answers. Never change requestId to replay an incomplete design.'},
        evaluationBrief:{type:'string',description:'start_optimization or create(mode="optimize"): benchmark optimization path when no explicit contractFile is supplied. Public task scope/coverage and output requirements, without gold answers. Omit contract/contractFile and provide stable requestId. Under default evaluationSource="auto", backend first checks non-overlapping train/valid tasks in local/built-in validation pools (zero LLM design cost), then controlled public-DB grounding for live-API domains, and finally falls back to the native output-only Evaluator. Results expose public tasks/scores only; humans retain full diagnostics.'},
        evaluationSource:{type:'string',enum:['auto','pool','web-grounded','design'],description:'Optional benchmark source selector for evaluationBrief on start_optimization or create(mode="optimize"). auto (default): train/valid validation pool replay -> controlled public-DB grounding (live-API agents) -> blind Evaluator design. pool: require train/valid pool match. web-grounded: fetch a non-user public DB record from allowlisted APIs. design: force independent Evaluator design.'},
        validationPoolPath:{type:'string',description:'Optional path to a user-supplied train/valid validation pool JSON or JSONL file (<=2 MiB, strictly rejecting test/held-out filenames or splits) read via native FS for benchmark replay.'},
        contractFile:{type:'string',description:'start_optimization or create(mode="optimize"): existing private UTF-8 JSON RSI v3 benchmark contract, at most 1 MiB, read by the backend through native Agent FS. Choose exactly one of contractFile, contract or evaluationBrief; omit evaluationSettings because the imported contract is frozen. Supply a stable requestId and preferably contractFileSha256. Do not read, transcribe or redesign private answers. Backend validates/calibrates the supplied scorer and records source/size/SHA-256; only public tasks/settings and the receipt are returned. No model call or arbitrary evaluator code is executed. Reuse the same requestId to recover the frozen import without rereading; failed/incomplete receipts need human inspection before another explicit attempt.'},
        contractFileSha256:{type:'string',description:'Optional recommended expected SHA-256 of the exact contractFile bytes: exactly 64 hexadecimal characters. Backend verifies the format and bytes; a mismatch fails before creating an experiment. Cannot be used without contractFile.'},
        evaluationSettings:{type:'object',additionalProperties:false,properties:{maxRounds:{oneOf:[{type:'integer'},{type:'null'}]},patience:{type:'integer'},timeoutMs:{oneOf:[{type:'integer'},{type:'null'}]},repetitions:{type:'integer'},qualityFloor:{oneOf:[{type:'number'},{type:'null'}]},allowedChanges:{type:'array',items:{type:'string',enum:['prompts','domain-resources','runtime-controls']}},minGain:{type:'number'},acceptancePolicy:{type:'string',enum:['quality-first','pareto']}},description:'Independent design settings: maxRounds 1–20 (default 3) or explicit null for no candidate-count cap; timeoutMs per execution 1000–3600000 (default 180000) or explicit null for no creator timer. Missing means default, null means the user selected unlimited; never substitute one for the other. patience stays finite (default1; 1–20 independently of the round cap) and manual cancellation remains supported. External-service authorization expiry, native tool/provider limits and explicit runtime budgets remain separate; unlimited never grants external cost permission. Repetitions 2–5(default2), qualityFloor null (no absolute floor) or 0–1; new independent designs default null, minGain 0–1(default .01). allowedChanges is an optional nonempty unique subset of prompts/domain-resources/runtime-controls; omit for automatic scope, acceptancePolicy quality-first by default. Valid quality gains may use more time/tokens; equal quality retains resource checks. Copy UI preferences; the Evaluator cannot override them. Existing frozen contracts are not migrated.'},
        requestId: { type: 'string', description: 'Required stable idempotency key for run_task, diagnose, and evaluationBrief/contractFile calls on start_optimization or create(mode="optimize"). Reuse the SAME key to recover its receipt. diagnose never replays an existing attempt/task scope with another key.' },
        attemptId:{type:'string',description:'diagnose: completed RSI v2 baseline or paired attempt id from evaluate. Uses one separate native tool-free model review of public Target trajectory metadata and output; never changes scores or acceptance.'},
        taskId:{type:'string',description:'diagnose: optional explicit task scope for a large cohort. Keeps original task/call reference indices. This is partial coverage, not a whole-cohort review.'},
        diagnosisId:{type:'string',description:'stage: optional completed public trajectory diagnosis motivating this bounded revision. Must belong to this experiment/current accepted version/contract. Its suggested family is advisory; actual diffs and frozen allowedChanges determine the permitted changes. Motivation is not measured improvement.'},
        authorizationRequestId:{type:'string',description:'Resume the exact task/evaluation after the human approved its in-conversation service card. Supply action and this reference; the Host restores the frozen original request. This field cannot approve services, enlarge limits or save an agent.'},
        runId: { type: 'string', description: 'inspect or feedback: task run id returned by run_task' },
        sourceRunId: { type: 'string', description: 'stage: link revision to a task receipt/feedback. run_task: reuse that run exact input and material snapshots on the selected version, omitting task and priorRunId; previous output is not injected. Explicit rerun, not paired improvement proof.' },
        priorRunId: { type: 'string', description: 'run_task follow-up: a completed task run in this conversation and the same preset version. Starts a new child with its prior input/output/feedback as context; not a resumed native child.' },
        task: { type: 'object', additionalProperties: false, required: ['input'], properties: {
          input: { type: 'string' },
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
        contract: { type: 'object', description: 'Build: optional {name,timeoutMs?:number|null,paidServices?:string[],maxRounds?:3,patience?:1}; no tasks/evaluator. Ordinary trials have no Creator deadline by default. Set a build timeout only when the user requests a hard limit. For a supplied benchmark optimize/start_optimization: {name,tasks:[{id,input,files?:{relativePath:text},attachments?:[{path,name,sha256?}],outputFile?:relativePath,checks:[{type:contains|equals|json-equals|min-length|json-field-equals|json-number,value,path?:JSONPointer,absoluteTolerance?:number,relativeTolerance?:number,required?:boolean}],calibration?:[{output:string,valid:boolean,quality:number}]}],evaluation:{protocol:"rsi-v2",mode:checks|rubric,rubric?,repetitions?:1,qualityFloor?:number|null,minGain?:0.01},maxRounds?:3,patience?:1,timeoutMs?:180000,paidServices?:string[]}. For build or comparison contracts, explicit maxRounds:null and timeoutMs:null mean user-selected unlimited; omissions retain defaults. No-improvement stopping/manual cancellation and external authorization still apply. For NEW comparisons use protocol:"rsi-v3", repetitions:2..5. Checks use role:"quality" for normal answers or role:"gate" for explicit hard constraints; omit required. Wrong well-formed quality answers stay valid. Rubric v3 adds evaluation.criteria:[{id,role,description}] and evaluation.calibration:[{taskId,output,expected:[{id,passed}]}], 2-8 private known correct/incorrect examples. The actual reviewer must pass calibration before Target calls; criteria have quoted evidence and code-computed totals. Existing v2 contracts keep their old semantics. Prefer independent evaluationBrief instead of authoring your own gold. RSI v2 checks require positive/negative calibration, exact typed required answers and stage.proposal; rubric uses a separate private reviewer. Each Case×Run is isolated and complete on both branches. Declared outputFile is read and hashed as final UTF-8 bytes; missing artifacts/reviewer failures are inconclusive, not low Target scores. Presence checks only test formatting. Legacy contracts remain readable; never rewrite historical scores. contract.allowedChanges optionally freezes a nonempty unique subset of prompts/domain-resources/runtime-controls (omit for automatic scope). Historical omitted qualityFloor retains .8; explicitly null disables only the absolute floor. Candidate changes cannot widen the frozen scope. Copied source stays unchanged; manual contracts create no model calls until evaluate. Materials are frozen through native FS (100 MiB cohort). Full quality is not a stop reason: preserve quality while improving resources. publish always requires the human Save click.' },
        spec: { type: 'object', description: 'For common file work omit tools to select the built-in file and search plugins, or pass tools:[] for text only. Every preset with non-empty tools automatically mounts in-process med_calc (and med_http_query when "web" is included), so deterministic computation and public GraphQL/REST POST queries work without Shell; reserve "shell" for non-Windows, explicit danger-full-access, or user-requested interactive CLI presets. Author a $bundle plugin when a separate reusable domain tool or artifactChecks verifier is required. Executable composition: {name,instructions,tools?:string[],toolConfigs?:{nativePluginPackage:config},entries?:object[],skills?:[{entryId,operationId}],clis?:[{entryId,operationId}],mcps?:[{entryId,operationId}],bindings?:[{entryId,plugin,tools:string[],purpose}],files?:{relativePath:literalSource},dependencies?:{package:exactVersion},customPlugins?:[{name,phase:agent|host,config}],composition?:{agent:NativeCordisEntry[],host:NativeCordisEntry[]},runtime?:{agentOptions?:{provider,model,reasoningEffort,maxTokens},activationProvider?:string,maxDepth?:integer,budget?:{maxModelCalls,maxTotalTokens}},externalServices?:[{label,tools:string[]}],artifactChecks?:[{tool,pathField,passField,requiredCriteria?:string[]}]}. The built-in names files, file-search, web, shell and todo are resolved automatically in tools and toolConfigs. Full native module IDs remain valid. externalServices binds custom paid/unknown service labels to exact registered tool names; match contract.paidServices labels, keep local tools out, never mark a service free to bypass confirmation. Native web/MCP use trusted mappings; legacy unbound paid custom declarations require broader dispatch consent. Counts are tool dispatches, not inner HTTP calls or monetary caps. Prefer sourceFiles for existing modules. skills imports verified downloaded files. clis imports prepared local CLI bindings as preset tools taking argv string arrays. mcps imports verified local preparation receipts; native clients are Agent scoped, actual names mapped automatically, dependencies remain local and business use unverified. Bindings declare custom/native implementation names. Agent $bundle tools can import taskContext(ctx,exec) from ./creator-context.mjs; inject fs/workingDirectory, use native policy and resolve output paths in task cwd, never process.cwd(). A file checker takes a pathField argument, reads the final task file with task.readArtifact(path), and renders JSON with artifactSha256 and passField. Historical inputField checks still accept exact text. Each requiredCriteria id must appear exactly once in JSON checks:[{id,passed:boolean}], and all must pass even if overall ok is true. Native composition accepts nested cordis:group/isolate and any resolvable native plugin module; inspect current Host schemas first. $bundle/subpath resolves files[subpath.mjs/js]. Runtime output caps and model options use native AgentOptions; budgets stop between direct model requests using reported usage, exclude descendant/external-tool costs and can overshoot by one request. Loop, compaction and memory belong to native plugins, not invented preset fields. Build may select model routes; comparisons freeze the route and permit output-cap changes only in runtime interventions. Host installation uses native plugin_manager approval; Host changes need an isolated comparison backend.' },
      },
    },
    output: { schema: { type: 'object' }, render: (_args, value) => {
      const task = value?.evidenceLevel === 'task-execution-not-comparative-evaluation'
      const receipt = task ? {handoff:taskFileHandoff(value), ...value,
        ...(Array.isArray(value.run?.output) ? {run:{...value.run, output:value.run.output.filter(block => block?.type !== 'reasoning')}} : {})} : value
      return [{type:'text', text:JSON.stringify(projectCreatorReceiptForModel(receipt), null, 2)}]
    } },
    // Per-execution deadlines belong to the frozen contract; omit the former
    // one-hour wrapper timer so explicit unlimited trials can be cancelled by
    // the native caller without a hidden creator-wide deadline.
    isConcurrencySafe: () => false,
    execute: async (args, exec) => normalizeToolJson(await service.execute(args, execution(exec))),
  }))
  if (ecosystem) off.push(ctx.tools.register({
    name: 'med_cli',
    description: 'Use SageMed CLI for search, targeted inspect, neighbors, create (draft/review/revise/build/history), metaharness edit and metaharness install. Begin with mounted capabilities. For a selected third-party Entry, install --dry-run returns its adapter, configuration and audit coverage together. Inspect only a question that still matters. Use the medical-create skill for bindings, installation jobs and recovery, and sagemed-component-authoring for draft creation and admission. Completed CLI preparations also return cliSnapshot.launcherPath for Hosts with command execution permission. External research follows native approval.',
    parameters: { type: 'object', additionalProperties: false, properties: {
       args: { type: 'array', items: { type: 'string' }, description: 'Pass an argument array. Search returns up to 10 candidates and supports --type and search --cursor TOKEN. For one selected Entry, install --dry-run first. Use inspect --section interfaces or audit when details still matter. A no-static-contract receipt stays valid for the same snapshot. Normal neighbors pages return next; continue the same query with --next and its serialized JSON.' },
       view: { type: 'string', enum: ['full'], description: 'Optional raw detail for inspect on one selected Entry only. Use the search cursor to review more candidates.' },
      research: { type: 'boolean', description: 'create draft or revise only; enable configured external research with native approval. New ordinary queries default offline. Saved service URLs, paper model calls and production/admission have separately classified effects and cannot be made offline by this flag; use create review or create history for read-only inspection.' },
      job: {type:'object',additionalProperties:false,required:['action'],properties:{action:{type:'string',enum:['list','status','recover','retry','cancel']},id:{type:'string'},waitMs:{type:'integer',description:'Optional wait budget in ms (0..60000, default 15000) for action:"status". Prefer native job_output(wait:true) when nativeJobId is returned.'}},description:'Installation controls. Omit args. Disjoint component installs may run concurrently (up to 4). When nativeJobId is returned, DSH delivers completion notices automatically and supports job_output(wait:true) — never use Shell sleep.'},
    } },
     output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, value.data?.projection === 'compact-search' || value.data?.context?.view === 'compact' ? 0 : 2) }] },
     timeoutMs: ecosystem.cliToolTimeoutMs, isConcurrencySafe: () => false,
    execute: async (args, exec) => normalizeToolJson(await ecosystem.executeTool(args, execution(exec))),
  }))
  return () => off.reverse().forEach(dispose => dispose())
}

export function scopedExecution(ctx, exec) {
  const nativeJobs = typeof ctx?.get === 'function' ? ctx.get('jobs') : ctx?.jobs
  return { ...exec, ...(typeof nativeJobs?.start === 'function' ? { nativeJobs } : {}), readMaterial: async (requestedPath, limit) => {
    if (!ctx.fs?.resolve || !ctx.fs?.readBytes || !ctx.workingDirectory?.ensure) throw new Error('Native Agent filesystem unavailable for attachment transfer')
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
  } }
}

