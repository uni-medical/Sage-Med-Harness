// LOCKED: false
import { addAbortListener } from 'node:events'
import { request } from 'node:https'
import { Agent } from 'undici'
import { validatePublicUrl } from '../shared/public-https.js'

export interface HttpObservation { url: string; status: number; contentType: string; bytes: Buffer; transport: string; attempts: Array<{ transport: string; error?: string }> }
export { publicAddress, validatePublicUrl } from '../shared/public-https.js'
/** GET only; pinned public DNS, strict TLS, no redirects/cookies/auth, finite body/timeout. */
export async function workflowHttpGet(value: string, signal?: AbortSignal, dependencies: {
  validate?: typeof validatePublicUrl
  maxAttempts?: number
  onAttempt?: (kind: string) => void
  transport?: (kind: string, target: Awaited<ReturnType<typeof validatePublicUrl>>, signal: AbortSignal) => Promise<{ status: number; contentType: string; bytes: Buffer }>
} = {}): Promise<HttpObservation> {
  const combined = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(30_000)])
  combined.throwIfAborted()
  let rejectAbort!: (reason: unknown) => void
  const canceled = new Promise<never>((_, reject) => {rejectAbort = reject})
  const listener = addAbortListener(combined, () => rejectAbort(combined.reason))
  try {
    const target = await Promise.race([(dependencies.validate ?? validatePublicUrl)(value), canceled])
    const attempts: HttpObservation['attempts'] = []
    const transports = ['node-fetch', 'node-https'].slice(0, dependencies.maxAttempts ?? 2)
    const transport = dependencies.transport ?? httpTransport
    for (const kind of transports) {
      combined.throwIfAborted()
      try {
        dependencies.onAttempt?.(kind)
        const reply = await Promise.race([transport(kind, target, combined), canceled])
        combined.throwIfAborted()
        attempts.push({ transport: kind })
        if (reply.status < 200 || reply.status >= 300) throw new RemoteStatusError(`HTTP ${reply.status}; no transport retry for a completed HTTP response`)
        return { ...reply, url: target.url.href, transport: kind, attempts }
      } catch (error) {
        combined.throwIfAborted()
        if (error instanceof RemoteStatusError) throw error
        attempts.push({ transport: kind, error: error instanceof Error ? error.message : String(error) })
        if (kind === transports.at(-1)) throw new Error(`HTTP transport failed: ${JSON.stringify(attempts)}`)
      }
    }
    throw new Error('HTTP transports exhausted')
  } finally {listener[Symbol.dispose]()}
}
class RemoteStatusError extends Error {}
async function httpTransport(kind: string, target: Awaited<ReturnType<typeof validatePublicUrl>>, signal: AbortSignal): Promise<{ status: number; contentType: string; bytes: Buffer }> {
  // Both clients use the already checked address; DNS rebinding cannot redirect the connection.
  const pinnedLookup = (_host: string, options: { all?: boolean }, callback: (...args: unknown[]) => void): void => {
    if (options.all) callback(null, [{ address: target.address, family: target.family }])
    else callback(null, target.address, target.family)
  }
  const maxBytes = 2_000_000
  if (kind === 'node-fetch') {
    const dispatcher = new Agent({ connect: { lookup: pinnedLookup as never, rejectUnauthorized: true } })
    try {
      const response = await fetch(target.url, { method: 'GET', redirect: 'error', signal, dispatcher, headers: { accept: 'application/json,text/plain,application/xml', 'user-agent': 'DSH-Med-public-evidence/1' } } as RequestInit)
      const chunks: Buffer[] = []; let size = 0
      for await (const chunk of response.body!) { size += chunk.length; if (size > maxBytes) throw new RemoteStatusError('HTTP body exceeds 2 MB'); chunks.push(Buffer.from(chunk)) }
      return { status: response.status, contentType: response.headers.get('content-type') ?? '', bytes: Buffer.concat(chunks) }
    } finally { await dispatcher.close() }
  }
  return await new Promise((resolve, reject) => {
    const req = request(target.url, { method: 'GET', lookup: pinnedLookup as never, signal, rejectUnauthorized: true, headers: { accept: 'application/json,text/plain,application/xml', 'user-agent': 'DSH-Med-public-evidence/1' } }, response => {
      const chunks: Buffer[] = []; let size = 0
      response.on('data', (chunk: Buffer) => { size += chunk.length; if (size > maxBytes) req.destroy(new RemoteStatusError('HTTP body exceeds 2 MB')); else chunks.push(chunk) })
      response.on('error', reject)
      response.on('end', () => resolve({ status: response.statusCode ?? 0, contentType: String(response.headers['content-type'] ?? ''), bytes: Buffer.concat(chunks) }))
    })
    req.on('error', reject); req.end()
  })
}
