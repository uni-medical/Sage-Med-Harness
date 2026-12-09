// LOCKED: false
import type { ReviewedPluginSourceRecipe } from './dsh-plugin-compatibility.js'

const entrypoint = 'lib/types/index.js'

export const omdshDeepResearchSource: ReviewedPluginSourceRecipe = {
  inputs: { [entrypoint]: 'a27cc22882a3577d8e4d6e169b4599fb7d665af6b8f01abdd0dfbdf681406db2' },
  adapt(sources) {
    const engineLookup = [
      "            const workflowEngine = ctx.get('agentPresets', false)?.serviceFor(parent, 'workflowEngine')",
      "                ?? ctx.get('workflowEngine', false);",
      '            if (workflowEngine === undefined)',
      "                throw new Error('deep_research requires a DSH workflow engine in the calling agent profile');",
      '            const run = workflowEngine.start({',
    ].join('\n')
    const installed = sources.get(entrypoint)!
      .replace("export const inject = ['tools', 'workflows'];", "export const inject = ['tools'];")
      .replace('            const run = ctx.workflows.start({', engineLookup)
    return { [entrypoint]: installed }
  },
}
