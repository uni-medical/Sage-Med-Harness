/** Internal Node CLI bridge. The prompt is local-file input, avoiding Windows argv limits. */
import { lstat, readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readWorkflowNativeDriverRequest } from './workflow-native-driver.js'

const [entry, profile, requestFile, ...argumentsAfterRequest] = process.argv.slice(2)
const nativeIntent = argumentsAfterRequest[0] === '--native-session' ? argumentsAfterRequest[1] : undefined
const patchFiles = nativeIntent ? argumentsAfterRequest.slice(2) : argumentsAfterRequest
if (!entry || !isAbsolute(entry) || !profile || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(profile) || !requestFile || !isAbsolute(requestFile)) throw new Error('invalid internal DSH workflow bridge invocation')
const text = await readFile(requestFile, 'utf8')
if (Buffer.byteLength(text) > 8_000_000) throw new Error('DSH workflow envelope exceeds 8 MB')
const request: unknown = JSON.parse(text)
if (typeof request !== 'object' || request === null || !('prompt' in request) || typeof request.prompt !== 'string') throw new Error('invalid DSH workflow envelope')
const overlays: string[] = []
if (patchFiles.length > 8) throw new Error('too many explicit DSH overlays')
for (const patch of patchFiles) {
  if (!isAbsolute(patch)) throw new Error('explicit DSH overlays must be absolute local files')
  const info = await lstat(patch)
  if (!info.isFile() || info.isSymbolicLink() || info.size > 2_000_000) throw new Error('invalid explicit DSH overlay file')
  overlays.push('--patch', patch)
}
if ('submission' in request && request.submission === 'structured') {
  const runtime = JSON.parse(await readFile(resolve(entry, '..', '..', 'package.json'), 'utf8')) as { version?: string }
  if (typeof runtime.version !== 'string') throw new Error('installed DSH runtime version is unknown')
  const patchPath = resolve(requestFile, '..', 'workflow-tools.patch.json')
  await writeFile(patchPath, JSON.stringify([{ insert: [{ id: 'dsh-med-workflow-tools', name: new URL('./workflow-dsh-tools.js', import.meta.url).href, config: { requestPath: requestFile, runtimeVersion: runtime.version } }] }]), { flag: 'wx', mode: 0o600 })
  overlays.push('--patch', patchPath)
}
if (nativeIntent) {
  if (!isAbsolute(nativeIntent) || !('submission' in request) || request.submission !== 'structured') throw Error('Native workflow requires a structured local intent')
  const { envelope } = await readWorkflowNativeDriverRequest(nativeIntent)
  if (resolve(envelope.requestPath) !== resolve(requestFile) || envelope.identity.runtimeEntry !== resolve(entry) || envelope.identity.profile !== profile || !process.env.DSH_HOME || envelope.identity.home !== resolve(process.env.DSH_HOME) || envelope.identity.cwd !== resolve(process.cwd())) throw Error('Native workflow bridge identity mismatch')
  const patchPath = resolve(requestFile, '..', 'workflow-native.patch.json')
  await writeFile(patchPath, JSON.stringify([{ id: 'headless-runner', disabled: true }, { insert: [{ id: 'dsh-med-native-workflow-driver', name: new URL('./workflow-native-driver.js', import.meta.url).href, config: { intentPath: nativeIntent } }] }]), { flag: 'wx', mode: 0o600 })
  overlays.push('--patch', patchPath)
}
process.argv = [process.execPath, entry, '--profile', profile, ...overlays, request.prompt]
await import(pathToFileURL(entry).href)
