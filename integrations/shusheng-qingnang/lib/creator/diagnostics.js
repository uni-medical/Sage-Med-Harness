import {matchesSkillDirectory} from './paths.js'
import {EVIDENCE_REVISION, isLegacyTool} from './compatibility.js'
/** Observations from native receipts only; tool success is not task correctness. */
export function taskDiagnostics(spec, run, bundled = {}) {
  const visible = new Set((run.evidence?.toolSet ?? []).map(t => t.name))
  const calls = run.toolCalls ?? []
  const failedInvocation = call => call.status === 'failed' || call.observation?.reportedOutcome === 'failure' || call.observation?.connectionStatus === 'failed'
  const unverifiedInvocation = call => call.observation?.reportedOutcome === 'unverified'
  const observedCall = name => ({name, available:visible.has(name),
    completed:calls.filter(call => call.name === name && call.status === 'completed' && !failedInvocation(call) && !unverifiedInvocation(call)).length,
    failed:calls.filter(call => call.name === name && failedInvocation(call)).length})
  return {
    evidenceRevision: EVIDENCE_REVISION,
    toolCoverage: [...new Set([...visible, ...calls.map(c => c.name)])].map(name => ({name,
      available: visible.has(name), calls: calls.filter(c => c.name === name).length,
      completed: calls.filter(c => c.name === name && c.status === 'completed').length,
      failed: calls.filter(c => c.name === name && c.status === 'failed').length,
      reportedFailures: calls.filter(c => c.name === name && c.observation?.reportedOutcome === 'failure').length,
      status: !calls.some(c => c.name === name) ? 'untried' : calls.some(c => c.name === name && (c.status !== 'completed' || failedInvocation(c))) ? 'incomplete-or-failed'
        : calls.some(c => c.name === name && unverifiedInvocation(c)) ? 'outcome-unverified' : 'calls-completed', businessVerified: false})),
    inputAccess: calls.flatMap(c => {
      const paths = [
        ...(c.observation?.inputPath ? [c.observation.inputPath] : []),
        ...(Array.isArray(c.observation?.inputPaths) ? c.observation.inputPaths : []),
      ]
      return paths.map(p => ({callId: c.callId, path: p, access: c.observation.access, completed: c.status === 'completed', interpretationVerified: false}))
    }),
    legacyTools: [...visible].filter(isLegacyTool),
    execution: {toolCalls: calls.length, completed: calls.filter(c => c.status === 'completed').length, failed: calls.filter(c => c.status === 'failed').length,
      reportedFailures: calls.filter(c => c.observation?.reportedOutcome === 'failure').length},
    externalEvidence: {blockedResponses: calls.filter(c => c.observation?.contentState === 'challenge-page-suspected').length, businessVerified: false},
    acceptance: {status: 'not-evaluated', scope: 'task execution receipts do not establish task quality'},
    bindings: (spec.entries ?? []).map(entry => {
      const entryId = entry.id ?? entry.entryId ?? null
      const binding = (spec.bindings ?? []).find(b => b.entryId === entryId)
      const skill = (spec.skills ?? []).find(s => s.entryId === entryId)
      const mcp=(bundled.mcps??[]).find(m=>m.entryId===entryId)
      const cli=(bundled.clis??[]).find(c=>c.entryId===entryId)
      if(!binding&&cli) {
        if (cli.publicTool) {
          const invocations = calls.filter(call => call.name === cli.publicTool);
          const successful = invocations.filter(call => call.status === 'completed' && call.observation?.reportedOutcome === 'success');
          const failed = invocations.filter(failedInvocation);
          const status = !visible.has(cli.publicTool) ? 'cli-tool-missing' : failed.length ? 'cli-call-failed'
            : successful.length ? 'cli-call-succeeded' : invocations.length ? 'cli-outcome-unverified' : 'cli-tool-available';
          return {entryId, status, tool:cli.publicTool, completed:successful.length, failed:failed.length,
            portable:false, businessVerified:false};
        }
        return {entryId,status:visible.has(cli.nativeShell)?'cli-launcher-prepared':'cli-shell-missing',
          nativeShell:cli.nativeShell,commandName:cli.commandName,portable:false,businessVerified:false,
          note:'Native Shell availability and the prepared launcher are separate from a successful CLI invocation.'}
      }
      if(!binding&&mcp) {
        const observations=mcp.publicTools.map(observedCall)
        const last=calls.findLast(c=>c.name==='medical_mcp_connect'&&c.observation?.mcpEntryId===entryId&&
          c.observation.connectionAction!=='status'&&c.observation.connectionStatus!=='unverified')?.observation
        const connection=last?.connectionStatus
        const lazyPending=mcp.activation==='lazy-native-discovery'&&!observations.some(t=>t.available)&&visible.has('medical_mcp_connect')
        const status=['requires-configuration','requires-approval','cancelled','cleanup-incomplete'].includes(connection)?connection:connection==='failed'?'mcp-connection-failed':lazyPending?'mcp-not-connected':!observations.every(t=>t.available)?'mcp-tools-missing':observations.some(t=>t.failed)?'mcp-tool-failure':observations.every(t=>t.completed)?'mcp-calls-completed':'mcp-tools-available'
        return {entryId,status,observations,portable:false,businessVerified:false,
          ...(last?.connectionCode?{connectionCode:last.connectionCode}:{}),
          note:'Names are generated from the verified preparation and current alpha.2 MCP naming contract. Call completion is not an external-data correctness or medical validation.'}
      }
      if (!binding && skill) {
        const receipt = (bundled.skills ?? []).find(s => s.entryId === entryId)
        const temporary=bundled.temporarySkills?.find(s=>s.entryId===entryId)
        const loaded = calls.find(c => c.name === 'skill' && c.status === 'completed' && c.observation?.loadResult === 'content-returned'
          && c.observation.requestedSkill === c.observation.loadedSkill && (temporary
            ? c.observation.loadedSkill===temporary.name && matchesSkillDirectory(c.observation.resourceBase,temporary)
            : bundled.packageName && matchesSkillDirectory(c.observation.resourceBase,receipt,bundled.packageName,bundled.bundleDirectory)))
        return {entryId, operationId: skill.operationId,
          status: loaded ? 'skill-loaded' : temporary ? 'temporary-skill-not-loaded' : visible.has('skill') ? 'packaged-skill-loader-available' : 'packaged-skill-loader-missing',
          skillLoadVerified: !!loaded, ...(loaded ? {skillName: loaded.observation.loadedSkill, callId: loaded.callId} : {}), toolProvenanceVerified: false,
          note: loaded ? 'The native skill result returned named content from the expected resource directory. This verifies loading, not business dependencies or medical correctness.' : 'Packaged files and generic Skill tool presence do not prove that this particular Skill was loaded.'}
      }
      if (!binding) return { entryId, status: 'source-only', toolProvenanceVerified: false }
      const observations = binding.tools.map(observedCall)
      return { entryId, plugin: binding.plugin, observations,
        status: !observations.every(t => t.available) ? 'missing-tools' : observations.some(t => t.failed) ? 'tool-failure' : observations.every(t => t.completed > 0) ? 'calls-completed' : 'available-untried',
        toolProvenanceVerified: false, note: 'Plugin-to-tool mapping is declared by the author; native receipts observe names and calls, not implementation provenance or medical correctness.' }
    }),
    failedTools: calls.filter(c => c.status === 'failed'),
    incompleteTools: calls.filter(c => c.status !== 'failed' && c.status !== 'completed'),
    sourceObservations: calls.filter(c => (c.name === 'web_fetch' || c.name === 'med_http_query') && c.observation).map(c => ({callId: c.callId, ...c.observation})),
    modelVerified: run.evidence?.modelVerified === true,
    toolSetFrozen: run.evidence?.toolSetFrozen === true,
    toolContractVerified: run.evidence?.toolContractVerified === true,
    mcpLifecycle: run.evidence?.mcpLifecycle ?? null,
    scientificValidation: false,
  }
}
