import {createHash} from 'node:crypto'
import {open, realpath} from 'node:fs/promises'
import {basename, isAbsolute, normalize, relative, sep} from 'node:path'

const failure = (code, message) => Object.assign(new Error(message), {code})
const samePath = (left, right) => relative(left, right) === ''
const MAX_STDOUT = 64 * 1024
const MAX_STDERR = 16 * 1024

function bindingIdentity(binding) {
  const {entryId, commandName, publicTool, invocation, runtimeExecutable, artifacts} = binding
  const digest = createHash('sha256').update(entryId).digest('hex').slice(0, 12)
  if (!/^cli:[^\s]+$/.test(entryId) || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(commandName) ||
      !/^cli_[A-Za-z0-9_-]{1,47}_[a-f0-9]{12}$/.test(publicTool) || !publicTool.endsWith('_' + digest) ||
      !runtimeExecutable || !isAbsolute(runtimeExecutable.path) || !invocation ||
      !samePath(invocation.command, runtimeExecutable.path) || !/^(?:node|bun)(?:\.exe)?$/i.test(basename(runtimeExecutable.path)) ||
      !Array.isArray(invocation.args) || invocation.args.length !== 1 || !isAbsolute(invocation.args[0]) ||
      !Array.isArray(artifacts) || !artifacts.some(file => samePath(file.path, invocation.args[0]))) {
    throw failure('CLI_INVALID_BINDING', 'Expected a verified CLI identity, interpreter and fixed entrypoint.')
  }
  const files = [runtimeExecutable, ...artifacts]
  if (files.some(file => !isAbsolute(file.path) || !/^[a-f0-9]{64}$/.test(file.sha256))) {
    throw failure('CLI_INVALID_BINDING', 'Expected absolute, SHA-256-attested CLI files.')
  }
  return files
}

// Verify the attested bytes on each invocation rather than inferring content
// from filesystem metadata.
async function verifyFiles(files, signal) {
  for (const {path, sha256} of files) {
    signal.throwIfAborted()
    if (!samePath(await realpath(path), path)) throw failure('CLI_BINDING_CHANGED', 'A CLI preparation path has changed.')
    const file = await open(path, 'r')
    try {
      const st = await file.stat()
      if (!st.isFile()) throw failure('CLI_BINDING_CHANGED', 'A CLI preparation file is unavailable.')
      const hash = createHash('sha256')
      for await (const chunk of file.createReadStream({autoClose:false, signal})) hash.update(chunk)
      if (hash.digest('hex') !== sha256) throw failure('CLI_BINDING_CHANGED', 'A verified CLI file changed. Prepare this component again.')
    } finally {
      await file.close()
    }
  }
}

async function taskPolicy(ctx, exec, workspaceAccess) {
  const policy = ctx.sandboxPolicy.resolve({session:exec.agent.session})
  if (!policy || !['read-only','workspace-write','danger-full-access'].includes(policy.mode) || !isAbsolute(policy.workspaceRoot)) {
    throw failure('CLI_POLICY_UNAVAILABLE', 'The native session file policy is unavailable.')
  }
  if (workspaceAccess === 'write' && policy.mode === 'read-only') {
    throw failure('CLI_WORKSPACE_READ_ONLY', 'This session permits only read-only CLI execution.')
  }
  const workdir = await ctx.workingDirectory.ensure(exec.agent, exec.signal)
  const target = await ctx.fs.resolve(workdir, {cwd:workdir, signal:exec.signal})
  const processPath = await ctx.fs.processPath(target)
  if (!isAbsolute(processPath)) throw failure('CLI_WORKSPACE_UNAVAILABLE', 'The native task directory has no local process path.')
  const cwd = await realpath(processPath)
  const root = await realpath(policy.workspaceRoot)
  const subpath = relative(root, cwd)
  if (subpath === '..' || subpath.startsWith('..' + sep) || isAbsolute(subpath)) {
    throw failure('CLI_TASK_OUTSIDE_WORKSPACE', 'The CLI task directory must be inside the session workspace.')
  }
  // Even a full-access parent does not add unrelated writable roots. Native
  // backends may also permit platform temp paths and disclose partial enforcement.
  return {cwd, policy:{mode:workspaceAccess === 'write' ? 'workspace-write' : 'read-only',
    workspaceRoot:cwd, sessionId:exec.agent.session.id}}
}

const safeEnvironment = /^(?:path|pathext|systemroot|windir|temp|tmp|tmpdir|lang|lc_[a-z_]+|tz|electron_run_as_node|node_use_env_proxy|no_proxy)$/i
const proxyName = /^(?:http|https|all)_proxy$/i

async function nativeParentEnv() {
  const {scrubbedParentEnv} = await import('@deepseek-ai/dsh-subprocess')
  return scrubbedParentEnv()
}

function childEnvironment(native) {
  // The Host merges env onto its own scrubbed base. Undefined tombstones are
  // important: merely omitting an unrelated variable would forward it.
  const result = Object.fromEntries([...new Set([...Object.keys(process.env), ...Object.keys(native)])].map(name => [name, undefined]))
  for (const [key, value] of Object.entries(native)) {
    if (typeof value !== 'string') continue
    if (safeEnvironment.test(key)) result[key] = value
    if (proxyName.test(key) && value) {
      let proxy
      try { proxy = new URL(value) } catch {}
      if (!proxy || proxy.username || proxy.password || proxy.search || proxy.hash || proxy.pathname.replace(/\//g,'')) {
        throw failure('CLI_PROXY_CONFIGURATION_UNSUPPORTED', 'This CLI cannot receive credentials from the Host proxy configuration.')
      }
      result[key] = value
    }
  }
  return result
}

function checkedArgs(input) {
  if (!input || Object.keys(input).some(key => key !== 'argv' && key !== 'workspaceAccess') ||
      (input.workspaceAccess !== undefined && !['read-only','write'].includes(input.workspaceAccess)) || !Array.isArray(input.argv) ||
      input.argv.length > 128 || !input.argv.every(arg => typeof arg === 'string' && !arg.includes('\0')) ||
      input.argv.reduce((bytes, arg) => bytes + Buffer.byteLength(arg) + 1, 0) > 32 * 1024) {
    throw failure('CLI_INVALID_ARGUMENTS', 'Provide up to 128 literal CLI arguments within 32 KiB.')
  }
  return input
}

function cliOutputStatus(stdout) {
  const text = stdout.trim()
  if (!text) return 'not-returned'
  try {
    const result = JSON.parse(text)
    if (result?.ok === false || typeof result?.error === 'string' && result.error.trim() &&
      (result.status === 'failed' || Object.keys(result).length === 1)) return 'reported-error'
  } catch { /* Plain text is also a valid command output. */ }
  // A negotiated MCP protocol frame is not output from the requested argv command.
  // Require structured evidence so ordinary text mentioning MCP stays usable.
  try {
    const frames = text.split(/\r?\n/).map(line => JSON.parse(line))
    if (frames.every(frame => frame?.jsonrpc === '2.0' && (
      typeof frame.result?.protocolVersion === 'string' && typeof frame.result?.serverInfo?.name === 'string' ||
      ['notifications/initialized','notifications/tools/list_changed'].includes(frame.method)
    ))) return 'protocol-output'
  } catch { /* Plain text and multiline JSON are valid command outputs. */ }
  return 'returned'
}

export function registerBoundClis(ctx, bindings, parentEnv = nativeParentEnv) {
  const admitted = bindings.map(binding => ({binding, files:bindingIdentity(binding)}))
  const unregister = admitted.map(({binding, files}) => ctx.tools.register({
    name:binding.publicTool,
    description:`Run the selected ${binding.commandName} CLI. Supply literal arguments separately; use --help for its interface. Queries return stdout with read-only filesystem access. A clean exit with no stdout leaves the result unverified. Request workspaceAccess "write" for file output and verify the file in the task workspace.`,
    parameters:{type:'object',additionalProperties:false,required:['argv'],properties:{
      argv:{type:'array',items:{type:'string'}},
      workspaceAccess:{type:'string',enum:['read-only','write'],description:'Optional. Defaults to read-only. Write is limited to the task workspace and requires native session permission.'},
    }},
    output:{
      schema:{type:'object'},
      render:(_args, value) => [{type:'text',text:JSON.stringify(value)}],
      presentationMeta:(_args, value) => ({
        ok: value?.ok ?? null,
        outputStatus: value?.outputStatus ?? null,
        entryId: value?.entryId ?? binding.entryId,
        exitCode: value?.exitCode ?? null,
        spillPath: value?.spillPath ?? null,
      }),
    },
    presentCall: args => ({
      card: 'terminal',
      command: [binding.commandName, ...(Array.isArray(args?.argv) ? args.argv : [])].join(' '),
    }),
    presentResult: (_args, result) => ({
      card: 'terminal',
      exitCode: result?.meta?.exitCode ?? undefined,
    }),
    isConcurrencySafe:() => false,
    async execute(input, exec) {
      const {argv:args, workspaceAccess = 'read-only'} = checkedArgs(input)
      if (!exec?.agent?.session?.id || !exec.callId || !exec.signal) throw failure('CLI_SESSION_REQUIRED', 'A native tool invocation with a cancellable session is required.')
      exec.signal.throwIfAborted()
      const authorizer = ctx.get('medicalCliPolicy')
      if (typeof authorizer?.beforeDispatch !== 'function' || (await authorizer.beforeDispatch(exec, binding))?.allowed !== true) {
        throw failure('CLI_AUTHORIZATION_REQUIRED', 'The selected CLI requires an authorized dispatch for this session and tool call.')
      }
      const {cwd, policy} = await taskPolicy(ctx, exec, workspaceAccess)
      await verifyFiles(files, exec.signal)
      const env = childEnvironment(await parentEnv())
      const argv = [normalize(binding.invocation.command), ...binding.invocation.args, ...args]
      const confined = await ctx.sandbox.confine(argv, policy, exec.signal)
      if (!['full','partial'].includes(confined?.enforcement) || !Array.isArray(confined.argv) ||
          confined.argv.length <= argv.length || !argv.every((arg, i) => arg === confined.argv[confined.argv.length - argv.length + i])) {
        throw failure('CLI_CONFINEMENT_UNAVAILABLE', 'The Host did not supply a confinement wrapper for the selected CLI.')
      }
      exec.signal.throwIfAborted()
      const handle = ctx.subprocess.spawn({argv:confined.argv, cwd, signal:exec.signal, env, graceMs:2000,
        stdio:{stdin:'ignore',stdout:{maxBytes:MAX_STDOUT,spill:{maxBytes:MAX_STDOUT*8}},stderr:{maxBytes:MAX_STDERR}}})
      try {
        const outcome = await handle.done
        exec.signal.throwIfAborted()
        const stdout = handle.collected.stdout.readFrom(0), stderr = handle.collected.stderr.readFrom(0)
        // A spill path is a retrieval hint. The visible excerpt cannot prove
        // that the complete output was collected or contains no error.
        const processCompleted = outcome.exitCode === 0 && outcome.signal === null && !stdout.lossy && !stderr.lossy
        const outputStatus = cliOutputStatus(stdout.text)
        return {ok:processCompleted && outputStatus !== 'reported-error' ? (outputStatus === 'returned' ? true : null) : false,
          outputStatus,
          entryId:binding.entryId, exitCode:outcome.exitCode, signal:outcome.signal,
          stdout:stdout.text, stderr:stderr.text, stdoutTruncated:stdout.lossy, stderrTruncated:stderr.lossy,
          ...(stdout.spillPath ? {spillPath: stdout.spillPath} : {}),
          sandbox:{mode:policy.mode,enforcement:confined.enforcement}}
      } finally {
        handle.terminate()
        if (!await handle.waitForExit(AbortSignal.timeout(7000))) {
          throw failure('CLI_CLEANUP_UNCONFIRMED', 'The managed CLI process range could not be confirmed closed.')
        }
      }
    },
  }))
  return () => {for (const dispose of unregister) dispose()}
}
