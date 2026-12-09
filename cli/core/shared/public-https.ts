// LOCKED: false
import { lookup } from 'node:dns/promises'
import { addAbortListener } from 'node:events'
import { request } from 'node:https'
import { isIP, type LookupFunction } from 'node:net'
import type { IncomingMessage } from 'node:http'

export function publicAddress(address: string): boolean {
  const ip = address.toLowerCase()
  if (isIP(ip) === 4) {
    const [a = 0, b = 0, c = 0] = ip.split('.').map(Number)
    return a > 0 && a < 224 && a !== 10 && a !== 127
      && !(a === 100 && b >= 64 && b <= 127) && !(a === 169 && b === 254)
      && !(a === 172 && b >= 16 && b <= 31) && !(a === 192 && (b === 0 || b === 168 || b === 88 && c === 99))
      && !(a === 198 && (b === 18 || b === 19 || b === 51 && c === 100)) && !(a === 203 && b === 0 && c === 113)
  }
  if (isIP(ip) !== 6) return false
  const [first, second] = ip.split(':')
  const prefix = Number.parseInt(first ?? '', 16)
  const group = Number.parseInt(second || '0', 16)
  return prefix >= 0x2000 && prefix <= 0x3fff && prefix !== 0x2002 && prefix !== 0x3fff
    && !(prefix === 0x2001 && (group <= 0x01ff || group === 0x0db8))
}

export async function validatePublicUrl(value: string): Promise<{ url: URL; address: string; family: number }> {
  const url = new URL(value)
  const hostname = url.hostname.replace(/\.$/, '')
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || (url.port && url.port !== '443')
    || hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local')
    || isIP(hostname.replaceAll(/[\[\]]/g, ''))) throw new Error('HTTP tool requires a public HTTPS hostname on port 443 without credentials')
  const addresses = await lookup(hostname, { all: true, verbatim: true })
  if (!addresses.length || addresses.some(item => !publicAddress(item.address))) throw new Error('HTTP destination resolves to a non-public address')
  const chosen = addresses.find(item => item.family === 4) ?? addresses[0]!
  return { url, ...chosen }
}

interface PublicHttpsGetOptions {
  maxBytes: number
  signal: AbortSignal
  accept: string
}

/** Recheck each redirect and pin the verified DNS address to the TLS request. */
export async function publicHttpsGet(value: string, options: PublicHttpsGetOptions):
  Promise<{ status: number; url: string; bytes: Buffer }> {
  const { signal, maxBytes, accept } = options
  signal.throwIfAborted()
  let stopListening: (() => void) | undefined
  const canceled = new Promise<never>((_, reject) => {
    const listener = addAbortListener(signal, () => reject(signal.reason))
    // Dispose once the HTTP connection has returned or the request is canceled.
    stopListening = () => listener[Symbol.dispose]()
  })
  try {
    for (let redirects = 0; redirects <= 4; redirects++) {
      signal.throwIfAborted()
      const target = await Promise.race([validatePublicUrl(value), canceled])
      const pinnedLookup: LookupFunction = (_host, config, callback) => {
        if (config.all) callback(null, [{ address: target.address, family: target.family }])
        else callback(null, target.address, target.family)
      }
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        const req = request(target.url, { method: 'GET', agent: false, lookup: pinnedLookup, signal,
          headers: { accept, 'user-agent': 'SageMed-Harness/public-literature' } }, resolve)
        req.once('error', reject)
        req.end()
      })
      const status = response.statusCode ?? 0
      if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
        response.destroy()
        value = new URL(response.headers.location, target.url).href
        continue
      }
      if (status < 200 || status >= 300) {
        response.destroy()
        return { status, url: target.url.href, bytes: Buffer.alloc(0) }
      }
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of response as AsyncIterable<Buffer>) {
        size += chunk.length
        if (size > maxBytes) {
          response.destroy()
          throw new Error('Public HTTPS response exceeds its byte limit')
        }
        chunks.push(chunk)
      }
      return { status, url: target.url.href, bytes: Buffer.concat(chunks, size) }
    }
    throw new Error('Public HTTPS redirect limit exceeded')
  } finally {
    stopListening?.()
  }
}
