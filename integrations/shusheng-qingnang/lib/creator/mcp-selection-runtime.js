/** Serialized into each generated bundle. The native client owns transport and
 * lifecycle; this adapter admits only the selected registrations in its scope.
 * definitions() without a scope is a global view and cannot verify these tools.
 */
export async function connectSelectedMcp(ctx, config, allowed, connect, {pythonNoProxy=false} = {}) {
  const selected = new Set(allowed), registered = new Map()
  let ready = false
  const prefix = 'mcp__' + config.serverName + '__'
  if (!selected.size || [...selected].some(name => !name.startsWith(prefix))) throw new Error('Invalid MCP tool selection')
  ctx.effect(() => ctx.tools.guard(exec => {
    if (exec.name.startsWith(prefix) && !selected.has(exec.name)) throw new Error('MCP tool is outside this preset selection')
  }), 'medical-creator.mcp-selection')
  const tools = new Proxy(ctx.tools, {get(target, key) {
    if (key === 'register') return (definition, options) => {
      // Apply on every native sync, including reconnects and tools/list_changed.
      // Local registrations cannot be filtered using tools.restrict().
      if (!selected.has(definition.name)) return () => {}
      const token = {}
      const wrapped = {...definition}
      if (typeof definition.execute === 'function') wrapped.execute = function(...args) {
        if (!ready || ctx.fiber?.uid === null || registered.get(definition.name) !== token) {
          throw Object.assign(new Error('The selected MCP tool generation is no longer ready; reconnect the component before retrying.'), {code:'MCP_TOOL_GENERATION_CHANGED'})
        }
        return definition.execute.apply(definition,args)
      }
      const dispose = target.register(wrapped, options)
      registered.set(definition.name, token)
      return () => {
        dispose()
        if (registered.get(definition.name) === token) registered.delete(definition.name)
      }
    }
    const value = Reflect.get(target, key, target)
    return typeof value === 'function' ? value.bind(target) : value
  }})
  const inertFiber = Object.assign(() => {}, {dispose: () => {}, uid: null})
  const hasMcpResourcesDep = deps => Array.isArray(deps)
    ? deps.includes('mcpResources')
    : Boolean(deps && typeof deps === 'object' && Object.hasOwn(deps, 'mcpResources'))
  const wrapContext = base => new Proxy(base, {get(target, key) {
    if (key === 'tools') return tools
    if (key === 'logger') return Reflect.get(target, 'logger', target)
    if (key === 'mcpResources') return undefined
    if (key === 'get') return name => name === 'tools' ? tools : name === 'mcpResources' ? undefined : target.get(name)
    if (key === 'inject' || key === 'using') {
      const rawInject = Reflect.get(target, key, target)
      if (typeof rawInject !== 'function') return rawInject
      return (deps, callback) => {
        if (hasMcpResourcesDep(deps)) return inertFiber
        return rawInject.call(target, deps, inner => callback(wrapContext(inner)))
      }
    }
    const value = Reflect.get(target, key, target)
    return typeof value === 'function' ? value.bind(target) : value
  }})
  const scoped = wrapContext(ctx)
  if (pythonNoProxy) {
    const bracketedHost = /(^|,)([ \t]*)\[([a-f\d:.]*:[a-f\d:.]+)\]([ \t]*)(?=,|$)/gi
    // FastMCP checks PyPI before stdio discovery. That unrelated HTTPX request
    // can abort startup on SOCKS hosts even for a fully local provider.
    const env = {...config.env, FASTMCP_CHECK_FOR_UPDATES:'off'}
    env.NO_PROXY = (process.env.NO_PROXY ?? process.env.no_proxy ?? '').replace(bracketedHost, '$1$2$3$4')
    env.no_proxy = (process.env.no_proxy ?? process.env.NO_PROXY ?? '').replace(bracketedHost, '$1$2$3$4')
    config = {...config, env}
  }
  await connect(scoped, config)
  const missing = [...selected].filter(name => !registered.has(name))
  if (missing.length) throw Object.assign(new Error('Prepared MCP did not register selected tools in the preset scope: ' + missing.join(', ')), {code:'MCP_SELECTION_MISSING'})
  ready = true
  return {available:()=>ctx.fiber?.uid===null?[]:[...selected].filter(name=>registered.has(name)),isReady:()=>ready && ctx.fiber?.uid!==null && [...selected].every(name=>registered.has(name))}
}
