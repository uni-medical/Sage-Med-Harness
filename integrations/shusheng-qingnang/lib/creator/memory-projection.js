/** Derive model-visible lessons from their real source experiment, never from
 * a caller-supplied owner or a legacy snapshot's claimed provenance. This does
 * not alter the durable audit log or any frozen comparison memory/digest. */
export function ownedMemory(state, rows, ownerSessionId) {
  if (typeof ownerSessionId !== 'string' || !ownerSessionId.trim()) return []
  return (Array.isArray(rows) ? rows : []).filter(row =>
    typeof row?.experimentId === 'string' && Object.hasOwn(state.experiments, row.experimentId) &&
    state.experiments[row.experimentId]?.ownerSessionId === ownerSessionId)
}
