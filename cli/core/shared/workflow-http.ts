// LOCKED: false
import { setTimeout as delay } from 'node:timers/promises'
import { addAbortListener } from 'node:events'
import { request } from 'node:https'
import { Agent } from 'undici'
import { validatePublicUrl } from './public-https.js'

export interface HttpObservation { url: string; status: number; contentType: string; bytes: Buffer; transport: string; attempts: Array<{ transport: string; error?: string }> }
export { publicAddress, validatePublicUrl } from './public-https.js'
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
        return { status:reply.status,contentType:reply.contentType,bytes:reply.bytes, url: target.url.href, transport: kind, attempts }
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

// Only repository metadata requested by the GitHub adapter is eligible. The
// general workflow client stays anonymous, including raw files and user URLs.
export async function githubRepositoryGet(value:string, signal:AbortSignal, options:{
  request?: (url:string,signal:AbortSignal,headers:Record<string,string>)=>Promise<HttpObservation>
  pause?: (ms:number)=>Promise<void>
} = {}) {
  const uri=new URL(value)
  if (uri.origin!=='https://api.github.com' || uri.username || uri.password || uri.hash ||
    !/^\/repos\/[\w.-]+\/[\w.-]+\/(?:commits\/HEAD|git\/trees\/[a-f0-9]{40}\?recursive=1|contents\/(?:[\w@.-]+\/)*examples\?ref=[a-f0-9]{40})$/.test(uri.pathname+uri.search))
    throw Error('invalid repository metadata request')
  const token=process.env.GH_TOKEN || process.env.GITHUB_TOKEN
  if (token && !/^[\w.-]{1,512}$/.test(token)) throw Error('invalid GitHub token format')
  const headers:Record<string,string>=token ? {authorization:'Bearer '+token} : {}
  const send=options.request ?? ((url,abort,auth)=>workflowHttpGet(url,abort,{
    transport:async (kind,target,combined)=>{
      const response=await httpTransport(kind,target,combined,auth,8*1024*1024)
      if (response.status>=400) throw new RepositoryError(response.status,response.retryAfter,response.reset,response.remaining)
      return response
    }
  }))
  for (let i=0;;i++) {
    signal.throwIfAborted()
    try {return await send(uri.href,signal,headers)}
    catch(error) {
      if (!(error instanceof RepositoryError)) throw error
      const wait=error.delayMs ?? 500*2**i
      if (i===2 || !error.retry || wait>3000) throw error
      await (options.pause ? options.pause(wait) : delay(wait,undefined,{signal}))
    }
  }
}

export class RepositoryError extends RemoteStatusError {
  readonly delayMs?: number
  readonly retry: boolean
  constructor(status:number, retry?:string, reset?:string, remaining?:string) {
    super('GitHub HTTP '+status)
    this.retry=[429,502,503,504].includes(status) || (status===403 && (!!retry || remaining==='0'))
    if (retry) this.delayMs=/^\d+$/.test(retry)?Number(retry)*1000:Math.max(0,Date.parse(retry)-Date.now()) || 4000
    else if (remaining==='0' && reset && /^\d+$/.test(reset)) this.delayMs=Math.max(0,Number(reset)*1000-Date.now())
  }
}

async function httpTransport(kind: string, target: Awaited<ReturnType<typeof validatePublicUrl>>, signal: AbortSignal,
  extra:Record<string,string>={}, maxBytes=2_000_000) {
  // Both clients use the already checked address; DNS rebinding cannot redirect the connection.
  const pinnedLookup = (_host: string, options: { all?: boolean }, callback: (...args: unknown[]) => void): void => {
    if (options.all) callback(null, [{ address: target.address, family: target.family }])
    else callback(null, target.address, target.family)
  }
  const headers={accept:'application/json,text/plain,application/xml','user-agent':'DSH-Med-public-evidence/1',...extra}
  const limits=(get:(name:string)=>string|null|undefined)=>({retryAfter:get('retry-after') ?? undefined,
    reset:get('x-ratelimit-reset') ?? undefined,remaining:get('x-ratelimit-remaining') ?? undefined})
  if (kind === 'node-fetch') {
    const dispatcher = new Agent({ connect: { lookup: pinnedLookup as never, rejectUnauthorized: true } })
    try {
      const response = await fetch(target.url, { method: 'GET', redirect: 'error', signal, dispatcher, headers } as RequestInit)
      const chunks: Buffer[] = []; let size = 0
      for await (const chunk of response.body!) { size += chunk.length; if (size > maxBytes) throw new RemoteStatusError('HTTP body exceeds '+(maxBytes===2_000_000?'2 MB':'8 MiB')); chunks.push(Buffer.from(chunk)) }
      return { ...limits(name=>response.headers.get(name)), status: response.status, contentType: response.headers.get('content-type') ?? '', bytes: Buffer.concat(chunks) }
    } finally { await dispatcher.close() }
  }
  return await new Promise<{status:number;contentType:string;bytes:Buffer} & ReturnType<typeof limits>>((resolve, reject) => {
    const req = request(target.url, { method: 'GET', lookup: pinnedLookup as never, signal, rejectUnauthorized: true, headers }, response => {
      const chunks: Buffer[] = []; let size = 0
      response.on('data', (chunk: Buffer) => { size += chunk.length; if (size > maxBytes) req.destroy(new RemoteStatusError('HTTP body exceeds '+(maxBytes===2_000_000?'2 MB':'8 MiB'))); else chunks.push(chunk) })
      response.on('error', reject)
      response.on('end', () => resolve({ ...limits(name=>response.headers[name]?.toString()), status: response.statusCode ?? 0, contentType: String(response.headers['content-type'] ?? ''), bytes: Buffer.concat(chunks) }))
    })
    req.on('error', reject); req.end()
  })
}
