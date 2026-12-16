// DSH used step-time registration predicates until it introduced root registries.
// Always query the selected root. A failed lookup must never become an empty tool set.
export function visibleTools(tools, scope) {
  const getAll = tools?.getAll
  const list = getAll ?? tools?.definitions
  if (typeof list !== 'function') throw new Error('DSH tool enumeration is unavailable')
  const entries = list.call(tools, scope)
  if (!Array.isArray(entries)) throw new Error('Invalid DSH tool registry')
  // Visit sparse slots too, as in the independently deployed MCP scope.
  for (const tool of entries) {
    const name = tool?.name
    if (typeof name !== 'string' || !name.trim()) throw new Error('Invalid DSH tool registry')
    // The PTC root exposes a program entry instead of the callable tools.
    if (getAll && name === 'run_code') {
      throw new Error('SageMed requires the native DSH tool registry. Disable PTC for this preset.')
    }
  }
  return entries
}

export function registerTool(tools, definition, options) {
  if (!options?.when || typeof tools?.getAll !== 'function') {
    if (typeof tools?.register !== 'function') throw new Error('DSH tool registration is unavailable')
    return tools.register(definition, options)
  }
  if (typeof tools.include !== 'function') throw new Error('DSH scoped tool inclusion is unavailable')
  // DSH checks the unscoped inventory when validating restrict({allow}).
  // Scoped discovery and dispatch must apply the same current-session gate.
  const visible = agent => agent === undefined || options.when({agent}) === true
  return tools.include({
    get: (name, agent) => name === definition.name && visible(agent) ? definition : undefined,
    getAll: agent => visible(agent) ? [definition] : [],
  })
}
