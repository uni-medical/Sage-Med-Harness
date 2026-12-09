// LOCKED: false
/** Hide only verified, unselected siblings of installed MCP tools in this agent's DSH scope. */
interface Agent {
  ctx: {tools: {restrict(filter: {deny: string[]}): unknown}}
}
interface ToolContext {
  tools: {definitions(agent: Agent): ReadonlyArray<{name: string}>}
  on(event: 'agent/created', handler: (event: {agent: Agent}) => void): void
  on(event: 'agent/pre-step', handler: (event: {agent: Agent}, next: () => unknown) => unknown): void
}
export const name = 'med-selected-mcp-tools'
export const inject = ['tools']

export function apply(ctx: ToolContext, config: {siblings: string[]}) {
  const siblings = new Set(config.siblings)
  function restrict(agent: Agent) {
    const deny = ctx.tools.definitions(agent).map(tool => tool.name).filter(name => siblings.has(name))
    if (deny.length) agent.ctx.tools.restrict({deny})
  }
  ctx.on('agent/created', ({agent}) => restrict(agent))
  // MCP servers may finish registering after agent creation.
  ctx.on('agent/pre-step', ({agent}, next) => {restrict(agent); return next()})
}
