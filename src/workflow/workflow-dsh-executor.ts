import { isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { dshArgv, run } from '../shared/process.js'
import type { DelegationOptions } from './workflow-delegation.js'
import { assertWorkflowNativeMarker, prepareWorkflowNativeSession, type NativeRoundWitness } from './workflow-native-driver.js'

/** Shared by the normal CLI and real-runtime acceptance; never installs a component. */
export function dshWorkflowExecutor(options: { cwd: string; profile: string; home: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; patchPaths?: string[]; nativeSession?: { mode: 'resume-v1' } }): DelegationOptions['execute'] {
  const patches = options.patchPaths ?? []
  if (patches.length > 8 || patches.some(path => !isAbsolute(path))) throw new Error('Workflow DSH patch paths must be absolute, with at most eight overlays')
  if (options.nativeSession !== undefined && (options.nativeSession.mode !== 'resume-v1' || Object.keys(options.nativeSession).some(key => key !== 'mode'))) throw Error('Invalid explicit native session mode')
  const execute: DelegationOptions['execute'] = async request => {
    assertWorkflowNativeMarker(request, options.nativeSession !== undefined)
    const prefix = await dshArgv(options.cwd)
    if (request.submission === 'structured' && !(prefix.length === 2 && prefix[0] === process.execPath)) throw new Error('Structured workflow requires the installed DSH Node entry; set DSH_FORGE_DSH_ENTRY to its lib/bin.js before execution')
    let native: Awaited<ReturnType<typeof prepareWorkflowNativeSession>> | undefined
    if (options.nativeSession) {
      if (!(prefix.length === 2 && prefix[0] === process.execPath)) throw Error('Native session requires the installed DSH Node runtime')
      const runtime = JSON.parse(await readFile(resolve(prefix[1]!, '..', '..', 'package.json'), 'utf8')) as { version?: string }
      if (typeof runtime.version !== 'string') throw Error('Native runtime version is unknown')
      native = await prepareWorkflowNativeSession(request, { cwd: options.cwd, profile: options.profile, home: options.home, runtimeEntry: prefix[1]!, runtimeVersion: runtime.version, patchPaths: patches })
    }
    const argv = prefix.length === 2 && prefix[0] === process.execPath
      ? [process.execPath, fileURLToPath(new URL('./workflow-dsh-entry.js', import.meta.url)), prefix[1]!, options.profile, resolve(request.reportPath, '..', 'request.json'), ...(native ? ['--native-session', native.path] : []), ...patches]
      : [...prefix, '--profile', options.profile, ...patches.flatMap(path => ['--patch', path]), request.prompt]
    const execution = await run(argv, { cwd: options.cwd, env: { ...(options.env ?? process.env), DSH_HOME: options.home }, timeoutMs: options.timeoutMs ?? 900_000, maxOutputBytes: 32 * 1024 * 1024 })
    if (native && execution.exitCode === 0) {
      const bytes = await readFile(native.envelope.witnessPath), witness = JSON.parse(bytes.toString('utf8')) as NativeRoundWitness
      if (witness.kind !== 'dsh-workflow-native-round-witness' || witness.runId !== request.runId || witness.round !== request.round || witness.sessionId !== native.envelope.identity.sessionId || witness.requestSha256 !== native.envelope.requestSha256 || witness.stopReason !== 'completed') throw Error('Native process did not produce the exact completed round witness')
      return { output: execution.stdout, stderr: execution.stderr, exitCode: execution.exitCode, dshProfile: options.profile, dshHome: options.home, nativeSession: { sessionId: witness.sessionId, witness: { path: native.envelope.witnessPath, sha256: createHash('sha256').update(bytes).digest('hex') } } }
    }
    return { output: execution.stdout, stderr: execution.stderr, exitCode: execution.exitCode, dshProfile: options.profile, dshHome: options.home }
  }
  if (options.nativeSession) Object.defineProperty(execute, 'nativeSessionProtocol', { value: 'dsh-native-session-resume-v1', writable: false, configurable: false, enumerable: true })
  return execute
}
