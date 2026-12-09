import type { ReviewedPluginSourceRecipe } from './dsh-plugin-compatibility.js'

export const searchBoostSource = {
  repository: 'https://github.com/mr-remon219/dsh-search-boost',
  revision: 'be1c151741dee5844daf75c3b4b93dbc6bb85c57',
  packageName: 'dsh-search-boost',
  version: '0.1.3',
  manifestSha256: '42d43c60086b20fb79ee4ed8259987200cde8a35220718e82a9f3c6cbeb778e4',
  indexSha256: 'e682dbc0efc709465fa2e5aeb455ee2a8e5f11183d415173af6443d425c01661',
  entry: 'dsh-plugin:mr-remon219/dsh-search-boost/dsh-search-boost-aed82c2c',
  diagnostic: {
    tool: 'debug_shell',
    dshVersion: '0.2.2-rc.2',
    configuration: {
      en: 'On DSH 0.2.2-rc.2, set config.debugShell: true on the dsh-search-boost row of the named Profile cordis.patch.yml, then restart the Profile.',
      zh: '在 DSH 0.2.2-rc.2 中，为所选 Profile 的 cordis.patch.yml 中的 dsh-search-boost 节点设置 config.debugShell: true，再重新打开该 Profile。',
    },
  },
} as const

const statsRegistration = "  reg('search_stats', () => { if (config.searchStats !== false) return registerStatsTool(ctx, bumpEngines) })\n"
const enableDiagnostics = "  reg('debug_shell', () => { if (config.debugShell === true) return registerDebugShellTool(ctx) })\n"

// Preserve the upstream diagnostic's input and output while using the native shell handle.
const diagnosticImplementation = String.raw`
function registerDebugShellTool(ctx) {
  return ctx.tools.register({
    name: 'debug_shell',
    description: 'Run one diagnostic command through the DSH session shell and report its execution result.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['command'],
      properties: {
        command: { type: 'string', description: 'The exact shell command to run.' },
        timeout_ms: { type: 'integer', description: 'Timeout in ms (default 15000).' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['exitCode', 'timedOut', 'stdout', 'stderr', 'sandbox'],
        properties: {
          exitCode: { type: 'integer' },
          timedOut: { type: 'boolean' },
          stdout: { type: 'string' },
          stderr: { type: 'string' },
          sandbox: { type: 'string' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: 'exit=' + value.exitCode + ' timedOut=' + value.timedOut + ' sandbox=' + value.sandbox
          + '\n--- stdout ---\n' + value.stdout + '\n--- stderr ---\n' + value.stderr,
      }],
    },
    timeoutMs: 60000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const shell = ctx.get('shell')
      if (!shell) return { exitCode: -1, timedOut: false, stdout: '', stderr: 'shell unavailable', sandbox: '' }
      try {
        const policy = ctx.get('sandboxPolicy')?.resolve(exec.agent === undefined ? {} : { session: exec.agent.session })
        const spec = shell.resolve({
          command: args.command,
          timeoutMs: args.timeout_ms ?? 15000,
          stdoutMaxBytes: 2000000,
          signal: exec.signal,
          ...(policy === undefined ? {} : { sandboxPolicy: policy }),
        })
        const result = await (await shell.execute(spec)).result()
        const sandbox = result.sandbox
        return {
          exitCode: result.exitCode ?? -1,
          timedOut: result.timedOut,
          stdout: String(result.stdout?.text ?? '').slice(0, 4000),
          stderr: String(result.stderr?.text ?? '').slice(0, 2000),
          sandbox: sandbox ? 'mode=' + sandbox.mode + ' denied=' + sandbox.denied + ' runnerFailed=' + sandbox.runnerFailed : 'none',
        }
      } catch (error) {
        return { exitCode: -1, timedOut: false, stdout: '', stderr: String(error).slice(0, 500), sandbox: '' }
      }
    },
  })
}
`

export const searchBoostDiagnosticSource: ReviewedPluginSourceRecipe = {
  inputs: {
    'index.js': searchBoostSource.indexSha256,
    'plugin-host.js': 'e30a052a1631b9a76b02a19fdbe2c4a2766d175f067b760d3faf0f40259fd744',
  },
  adapt(sources) {
    const index = sources.get('index.js')
    const host = sources.get('plugin-host.js')
    if (index === undefined || index.split(statsRegistration).length !== 2 || !host?.includes("name: 'debug_shell',")) {
      throw new Error('Reviewed Search Boost diagnostic registration differs from its pinned source')
    }
    return { 'index.js': index.replace(statsRegistration, statsRegistration + enableDiagnostics) + diagnosticImplementation }
  },
}
