// LOCKED: false
/** Hide only verified, unselected siblings of installed MCP tools in this agent's DSH scope. */
interface Agent {
  ctx: {tools: {restrict(filter: {deny: string[]}): unknown}}
}
type ListTools = (agent: Agent) => unknown
interface ToolContext {
  tools: {definitions?: ListTools, getAll?: ListTools}
  on(event: 'agent/created', handler: (event: {agent: Agent}) => void): void
  on(event: 'agent/pre-step', handler: (event: {agent: Agent}, next: () => unknown) => unknown): void
}
export const name = 'med-selected-mcp-tools'
export const inject = ['tools']

export function apply(ctx: ToolContext, config: {siblings: string[]}) {
  const siblings = new Set(config.siblings)
  function restrict(agent: Agent) {
    const tools = ctx.tools
    const getAll = tools?.getAll
    const enumerate = getAll ?? tools?.definitions
    if (typeof enumerate !== 'function') throw new Error('DSH tool enumeration is unavailable')
    const entries = enumerate.call(tools, agent)
    if (!Array.isArray(entries)) throw new Error('Invalid DSH tool registry')
    // Validate every entry (including sparse slots) before changing the agent's scope.
    const deny: string[] = []
    for (const tool of entries) {
      const name: unknown = tool?.name
      if (typeof name !== 'string' || !name.trim()) throw new Error('Invalid DSH tool registry')
      if (getAll && name === 'run_code') throw new Error('Selected MCP tools require a native DSH registry')
      if (siblings.has(name)) deny.push(name)
    }
    if (deny.length) agent.ctx.tools.restrict({deny})
  }
  ctx.on('agent/created', ({agent}) => restrict(agent))
  // MCP servers may finish registering after agent creation.
  ctx.on('agent/pre-step', ({agent}, next) => {restrict(agent); return next()})
}
