/** One executable definition remains the bundle spec. This is a derived
 * selection receipt, not another agent manifest or an automatic installer. */
export function preparedComponents(jobs = []) {
  return jobs.filter(job => job.status === 'completed').flatMap(job => {
    const skill = job.result?.skillBinding, mcp = job.result?.mcpBinding, cli=job.result?.cliBinding
    const binding = mcp ?? cli ?? skill
    return binding ? [{entryId: binding.entryId, kind: mcp ? 'mcp' : cli ? 'cli' : 'skill', binding,
      preparationStatus: 'completed', bindingRecheckedOnImport: true, businessVerified: false}] : []
  })
}
export function reviewComposition(spec, prepared = [], decisions = []) {
  if (!Array.isArray(decisions) || decisions.length > 100 || decisions.some(d => !d || Object.keys(d).some(k => !['entryId','reason'].includes(k)) || typeof d.entryId !== 'string' || typeof d.reason !== 'string' || !d.reason.trim() || d.reason.length > 2000)) throw new Error('componentDecisions requires entryId and a concrete reason')
  const selected = new Set([...(spec.skills ?? []), ...(spec.mcps ?? []), ...(spec.clis ?? []), ...(spec.bindings ?? [])].map(x => x.entryId))
  const entries = (spec.entries ?? []).map(entry => {
    const entryId = entry.id ?? entry.entryId
    return {entryId, selected: selected.has(entryId), status: selected.has(entryId) ? 'bound-in-spec' : prepared.some(p => p.entryId === entryId) ? 'prepared-but-unbound' : 'source-only',
      reason: decisions.find(d => d.entryId === entryId)?.reason ?? entry.note ?? null}
  })
  return {entries, availableNotSelected: prepared.filter(p => !selected.has(p.entryId)).map(p => ({...p,reason:decisions.find(d=>d.entryId===p.entryId)?.reason??null})),
    warnings: entries.filter(e => !e.selected && !e.reason).map(e => ({entryId:e.entryId, message:'Record why this discovered component is only a source or bind its actual capability.'})),
    automaticAttachment: false}
}
