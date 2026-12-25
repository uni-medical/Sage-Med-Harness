// LOCKED: false
import { spawn } from 'node:child_process'
import { remainingProcessTimeout } from '../../shared/process.js'
import { addAbortListener } from 'node:events'
import { createInterface } from 'node:readline'
import { join } from 'node:path'

export interface McpProbeResult {
  protocolVersion: string
  tools: string[]
  toolDescriptors: McpToolDescriptor[]
}

export type RemoteMcpAccess =
  | { kind: 'public' }
  | { kind: 'oauth'; resourceMetadataUrl: string }
  | { kind: 'credentials' }

export interface McpToolDescriptor {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
  outputSchema?: Record<string, unknown>
}

interface JsonRpcResponse {
  id?: unknown
  result?: unknown
  error?: { code?: unknown; message?: unknown }
}

const PROTOCOL_VERSION = '2024-11-05'
const MAX_PROTOCOL_BYTES = 4 * 1024 * 1024
const MAX_TOOL_COUNT = 1_000

function oauthResourceMetadata(response: Response): string | undefined {
  const challenge = response.headers.get('www-authenticate')
  if (challenge === null || !/\bbearer\b/i.test(challenge)) return undefined
  const match = /\bresource_metadata\s*=\s*"([^"]+)"/i.exec(challenge)
  if (match === null) return undefined
  try {
    const url = new URL(match[1]!)
    if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return undefined
    return url.toString()
  } catch {
    return undefined
  }
}

/** Determine whether a remote MCP can be contacted directly or needs an OAuth-capable bridge. */
export async function inspectRemoteMcpAccess(url: string, fetcher: typeof fetch, timeoutMs = 15_000): Promise<RemoteMcpAccess> {
  const response = await fetcher(url, {
    method: 'POST',
    headers: {
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      'MCP-Protocol-Version': PROTOCOL_VERSION,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'dsh-med', version: '0.1.0' } },
    }),
    redirect: 'error',
    signal: AbortSignal.timeout(remainingProcessTimeout(timeoutMs)),
  })
  try {
    if (response.status === 401 || response.status === 403) {
      const resourceMetadataUrl = oauthResourceMetadata(response)
      return resourceMetadataUrl === undefined ? { kind: 'credentials' } : { kind: 'oauth', resourceMetadataUrl }
    }
    if (!response.ok) throw new Error(`remote MCP access check returned HTTP ${response.status}`)
    return { kind: 'public' }
  } finally { await response.body?.cancel().catch(() => undefined) }
}

function schema(value: unknown, label: string): Record<string, unknown> | undefined {
  if (value === undefined) return undefined
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`)
  return value as Record<string, unknown>
}

/** Validate the exact descriptor collection returned by MCP tools/list. */
export function parseMcpToolDescriptors(rawTools: unknown): McpToolDescriptor[] {
  if (!Array.isArray(rawTools) || rawTools.length === 0 || rawTools.length > MAX_TOOL_COUNT) throw new Error('MCP tools/list returned an invalid tool collection')
  const descriptors = rawTools.map((raw, index) => {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`MCP tools/list tool ${index} must be an object`)
    const tool = raw as { name?: unknown; description?: unknown; inputSchema?: unknown; outputSchema?: unknown }
    if (typeof tool.name !== 'string' || tool.name.trim() === '' || tool.name.length > 256 || /[\0\r\n]/.test(tool.name)) throw new Error('MCP tools/list returned an invalid tool name')
    if (tool.description !== undefined && (typeof tool.description !== 'string' || tool.description.length > 65_536 || /\0/.test(tool.description))) throw new Error(`MCP tool ${tool.name} returned an invalid description`)
    const inputSchema = schema(tool.inputSchema, `MCP tool ${tool.name} inputSchema`)
    const outputSchema = schema(tool.outputSchema, `MCP tool ${tool.name} outputSchema`)
    return {
      name: tool.name,
      ...(tool.description === undefined ? {} : { description: tool.description }),
      ...(inputSchema === undefined ? {} : { inputSchema }),
      ...(outputSchema === undefined ? {} : { outputSchema }),
    }
  })
  if (new Set(descriptors.map(tool => tool.name)).size !== descriptors.length) throw new Error('MCP tools/list returned duplicate tool names')
  return descriptors.sort((left, right) => left.name.localeCompare(right.name))
}

/** 数据：当前请求编号与线协议对象；算法：只接受对应请求的完整 JSON-RPC 响应。 */
function correlatedResponse(value: unknown, id: number): JsonRpcResponse | undefined {
  if (!value || typeof value !== 'object' || !('id' in value) || value.id !== id || 'method' in value) return undefined
  if (!('jsonrpc' in value) || value.jsonrpc !== '2.0' || ('result' in value) === ('error' in value)) {
    throw new Error(`invalid MCP JSON-RPC response for request ${id}`)
  }
  if ('error' in value) {
    const error = value.error
    if (!error || typeof error !== 'object' || !('code' in error) || !Number.isInteger(error.code)
      || !('message' in error) || typeof error.message !== 'string') throw new Error(`invalid MCP JSON-RPC error for request ${id}`)
  }
  return value as JsonRpcResponse
}

/** 数据：工具发现回执；算法：读取每一页及下一游标，限制页数、总工具量和重复游标。 */
async function discoverTools(request: (id: number, method: string, params: Record<string, unknown>) => Promise<JsonRpcResponse>): Promise<McpToolDescriptor[]> {
  const collected: unknown[] = []
  const cursors = new Set<string>()
  let cursor: string | undefined
  for (let page = 0; page <= MAX_TOOL_COUNT; page++) {
    const response = await request(page + 2, 'tools/list', cursor === undefined ? {} : { cursor })
    const { tools, nextCursor } = toolPage(response)
    if (collected.length + tools.length > MAX_TOOL_COUNT) throw new Error('MCP tools/list exceeds the total tool limit')
    collected.push(...tools)
    if (nextCursor === undefined) return parseMcpToolDescriptors(collected)
    if (cursors.has(nextCursor)) throw new Error('MCP tools/list repeated a pagination cursor')
    cursors.add(nextCursor)
    cursor = nextCursor
  }
  throw new Error('MCP tools/list exceeds the pagination limit')
}

/** 数据：单页响应；算法：验证工具数组和不透明的下一页游标。 */
function toolPage(response: JsonRpcResponse): {tools: unknown[]; nextCursor?: string} {
  if (response.error !== undefined) throw new Error(`MCP request failed: ${String(response.error.message ?? response.error.code ?? 'unknown error')}`)
  const result = response.result
  if (result === null || typeof result !== 'object' || Array.isArray(result)) throw new Error('MCP tools/list returned no result object')
  const {tools, nextCursor} = result as {tools?: unknown; nextCursor?: unknown}
  if (!Array.isArray(tools)) throw new Error('MCP tools/list returned an invalid tool collection')
  if (nextCursor !== undefined && (typeof nextCursor !== 'string' || nextCursor.length === 0)) {
    throw new Error('MCP tools/list returned an invalid pagination cursor')
  }
  return {tools, ...(nextCursor === undefined ? {} : {nextCursor})}
}

function initializedVersion(response: JsonRpcResponse): string {
  if (response.error !== undefined) throw new Error(`MCP initialize failed: ${String(response.error.message ?? response.error.code ?? 'unknown error')}`)
  const result = response.result
  if (result === null || typeof result !== 'object' || Array.isArray(result)) throw new Error('MCP initialize returned no result object')
  const version = (result as { protocolVersion?: unknown }).protocolVersion
  if (typeof version !== 'string' || version.trim() === '') throw new Error('MCP initialize returned no protocol version')
  return version
}

export const stdioMcpProbeTimeoutMs=120_000

/** Start a local stdio MCP server and require initialize plus tools/list to succeed. */
export async function probeStdioMcpTools(command: string, args: readonly string[], options: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }): Promise<McpProbeResult> {
  const timeoutMs = remainingProcessTimeout(options.timeoutMs ?? stdioMcpProbeTimeoutMs)
  return await new Promise<McpProbeResult>((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      shell: false,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let settled = false
    let completed = false
    let forceTimer: NodeJS.Timeout | undefined
    let groupCheckTimer: NodeJS.Timeout | undefined
    let outputBytes = 0
    let stderrHead = ''
    let stderrTail = ''
    let stdoutTail = ''
    // 数据：有界启动输出；算法：同时保留开头提示与结尾异常，不让长 traceback 隐藏根因。
    const diagnosticOutput = (): string => [stderrHead.trim(), stderrTail !== stderrHead ? stderrTail.trim() : '', stdoutTail.trim()].filter(Boolean).join('\n')
    const pending = new Map<number, { resolve: (value: JsonRpcResponse) => void; reject: (error: Error) => void }>()
    const finish = (error?: Error, value?: McpProbeResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      for (const waiter of pending.values()) waiter.reject(error ?? new Error('MCP process stopped'))
      pending.clear()
      const complete = (): void => {
        if (completed) return
        completed = true
        if (forceTimer !== undefined) clearTimeout(forceTimer)
        if (groupCheckTimer !== undefined) clearTimeout(groupCheckTimer)
        if (error !== undefined) reject(error)
        else resolve(value!)
      }
      child.once('close', complete)
      child.stdin.end()
      if (process.platform === 'win32' && child.pid !== undefined) {
        child.removeListener('close', complete)
        const taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe')
        const killer = spawn(taskkill, ['/pid', String(child.pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' })
        killer.once('close', () => {
          groupCheckTimer = setTimeout(complete, 25)
        })
        killer.once('error', () => {
          child.kill()
          groupCheckTimer = setTimeout(complete, 25)
        })
      } else {
        child.removeListener('close', complete)
        const groupExists = (): boolean => {
          if (child.pid === undefined) return false
          try {
            process.kill(-child.pid, 0)
            return true
          } catch (groupError) {
            return (groupError as NodeJS.ErrnoException).code !== 'ESRCH'
          }
        }
        try {
          if (child.pid !== undefined) process.kill(-child.pid, 'SIGTERM')
          else child.kill('SIGTERM')
        } catch {
          child.kill('SIGTERM')
        }
        const checkGroup = (): void => {
          if (!groupExists()) return complete()
          if (forceTimer !== undefined) return
          forceTimer = setTimeout(() => {
            try {
              if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL')
              else child.kill('SIGKILL')
            } catch {
              child.kill('SIGKILL')
            }
            groupCheckTimer = setTimeout(complete, 25)
          }, 1_000)
        }
        child.once('close', checkGroup)
        groupCheckTimer = setTimeout(checkGroup, 25)
      }
      if (process.platform === 'win32') {
        forceTimer = setTimeout(() => {
          child.stdin.destroy()
          child.stdout.destroy()
          child.stderr.destroy()
          child.unref()
          complete()
        }, 5_000)
        forceTimer.unref()
      } else if (forceTimer === undefined) {
        forceTimer = setTimeout(() => {
          try {
            if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL')
            else child.kill('SIGKILL')
          } catch {
            child.kill('SIGKILL')
          }
          groupCheckTimer = setTimeout(complete, 25)
        }, 1_000)
      }
    }
    const timer = setTimeout(() => finish(new Error(`MCP probe timed out after ${timeoutMs} ms${diagnosticOutput() ? `: ${diagnosticOutput()}` : ''}`)), timeoutMs)
    child.stdout.on('data', chunk => {
      const text = Buffer.from(chunk as Uint8Array).toString('utf8')
      outputBytes += Buffer.byteLength(chunk as Uint8Array)
      stdoutTail = `${stdoutTail}${text}`.slice(-8_192)
      if (outputBytes > MAX_PROTOCOL_BYTES) finish(new Error('MCP stdout exceeded 4 MiB'))
    })
    const lines = createInterface({ input: child.stdout })
    lines.on('line', line => {
      const trimmed = line.trim()
      if (trimmed === '') return
      let message: unknown
      try {
        message = JSON.parse(trimmed)
      } catch {
        return
      }
      if (!message || typeof message !== 'object' || !('id' in message) || typeof message.id !== 'number') return
      const waiter = pending.get(message.id)
      if (!waiter) return
      try {
        const response = correlatedResponse(message, message.id)
        if (!response) return
        pending.delete(message.id)
        waiter.resolve(response)
      } catch (error) { finish(error as Error) }
    })
    child.stdin.on('error', error => finish(new Error(`MCP stdin failed: ${error.message}`)))
    child.stderr.on('data', chunk => {
      const text = Buffer.from(chunk as Uint8Array).toString('utf8')
      stderrHead = `${stderrHead}${text}`.slice(0, 8_192)
      stderrTail = `${stderrTail}${text}`.slice(-8_192)
    })
    child.on('error', error => finish(new Error(`could not start MCP server: ${error.message}`)))
    child.on('close', code => {
      if (settled) return
      const detail = diagnosticOutput()
      setImmediate(() => {
        if (!settled) finish(new Error(`MCP server exited before verification (${code ?? 'signal'})${detail === '' ? '' : `: ${detail}`}`))
      })
    })
    const request = (id: number, method: string, params: Record<string, unknown>): Promise<JsonRpcResponse> => {
      return new Promise((requestResolve, requestReject) => {
        pending.set(id, { resolve: requestResolve, reject: requestReject })
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`, error => {
          if (error !== null && error !== undefined) {
            pending.delete(id)
            requestReject(error)
          }
        })
      })
    }
    void (async () => {
      try {
        const initialized = await request(1, 'initialize', {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'dsh-med', version: '0.1.0' },
        })
        const protocolVersion = initializedVersion(initialized)
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`)
        const toolDescriptors = await discoverTools(request)
        finish(undefined, { protocolVersion, tools: toolDescriptors.map(tool => tool.name), toolDescriptors })
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)))
      }
    })()
  })
}

/** 数据：远端 JSON 文本；算法：解析出错时保留当前请求阶段。 */
function parseRemoteJson(text: string, label: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new Error(`remote MCP ${label} returned invalid JSON`)
  }
}

/** 数据：流式 SSE 片段；算法：组装跨包或多行事件，从通知中定位匹配的 JSON-RPC 响应。 */
async function readSseResponse(chunks: AsyncIterable<string>, id: number, label: string): Promise<JsonRpcResponse | undefined> {
  let partial = '', afterCR = false
  const data: string[] = []
  for await (const chunk of chunks) {
    if (chunk === '') continue
    let offset = afterCR && chunk.startsWith('\n') ? 1 : 0
    const breaks = /\r\n|[\r\n]/g
    breaks.lastIndex = offset
    for (const match of chunk.matchAll(breaks)) {
      const line = partial + chunk.slice(offset, match.index)
      partial = ''
      offset = match.index + match[0].length
      if (line === '') {
        const text = data.join('\n').trim()
        data.length = 0
        if (text !== '' && text !== '[DONE]') {
          const reply = correlatedResponse(parseRemoteJson(text, label), id)
          if (reply) return reply
        }
      } else if (line === 'data' || line.startsWith('data:')) {
        data.push(line.slice(5).replace(/^ /, ''))
      }
    }
    partial += chunk.slice(offset)
    afterCR = chunk.endsWith('\r')
  }
}

/** 数据：一轮请求的响应流；算法：按字节限流，取到当前响应或出错后立即释放连接。 */
async function remoteResponse(response: Response, label: string, signal: AbortSignal, id?: number): Promise<JsonRpcResponse | undefined> {
  const reader = response.body?.getReader()
  const abort = addAbortListener(signal, () => { void reader?.cancel(signal.reason).catch(() => undefined) })
  let size = 0
  async function* readChunks() {
    if (!reader) return
    const decoder = new TextDecoder()
    for (;;) {
      const {done, value} = await reader.read()
      signal.throwIfAborted()
      if (done) break
      size += value.byteLength
      if (size > MAX_PROTOCOL_BYTES) throw new Error('remote MCP response exceeds 4 MiB')
      yield decoder.decode(value, {stream: true})
    }
    yield decoder.decode()
  }
  try {
    signal.throwIfAborted()
    if (response.status === 401 || response.status === 403) throw new Error(`remote MCP requires authentication (HTTP ${response.status})`)
    if (!response.ok) throw new Error(`remote MCP ${label} returned HTTP ${response.status}`)
    if (id === undefined) return
    if (Number(response.headers.get('content-length')) > MAX_PROTOCOL_BYTES) throw new Error('remote MCP response exceeds 4 MiB')
    const chunks = readChunks()
    const contentType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
    if (contentType === 'text/event-stream') return await readSseResponse(chunks, id, label)
    const content: string[] = []
    for await (const chunk of chunks) content.push(chunk)
    const text = content.join('').trim()
    if (text === '') return
    const reply = correlatedResponse(parseRemoteJson(text, label), id)
    if (!reply) throw new Error(`remote MCP ${label} response does not match request ${id}`)
    return reply
  } finally {
    abort[Symbol.dispose]()
    if (reader) {
      try { await reader.cancel().catch(() => undefined) }
      finally { reader.releaseLock() }
    }
  }
}

/** Probe a Streamable HTTP MCP endpoint before it is persisted in DSH. */
export async function probeRemoteMcpTools(url: string, fetcher: typeof fetch, timeoutMs = 30_000, extraHeaders: Readonly<Record<string, string>> = {}): Promise<McpProbeResult> {
  const signal = AbortSignal.timeout(remainingProcessTimeout(timeoutMs))
  let session: string | undefined
  let protocolVersion = PROTOCOL_VERSION
  const post = async (method: string, params: Record<string, unknown>, id?: number): Promise<JsonRpcResponse | undefined> => {
    signal.throwIfAborted()
    const headers = new Headers(extraHeaders)
    headers.set('Accept', 'application/json, text/event-stream')
    headers.set('Content-Type', 'application/json')
    headers.set('MCP-Protocol-Version', protocolVersion)
    headers.delete('Mcp-Session-Id')
    if (session !== undefined) headers.set('Mcp-Session-Id', session)
    const response = await fetcher(url, {method: 'POST', headers, body: JSON.stringify({jsonrpc: '2.0', id, method, params}), redirect: 'error', signal})
    const value = await remoteResponse(response, method, signal, id)
    if (method === 'initialize') session = response.headers.get('mcp-session-id') ?? undefined
    return value
  }
  const initialized = await post('initialize', {protocolVersion, capabilities: {}, clientInfo: {name: 'dsh-med', version: '0.1.0'}}, 1)
  if (initialized === undefined) throw new Error('remote MCP initialize returned no response')
  protocolVersion = initializedVersion(initialized)
  await post('notifications/initialized', {})
  const toolDescriptors = await discoverTools(async (id, method, params) => {
    const listed = await post(method, params, id)
    if (listed === undefined) throw new Error('remote MCP tools/list returned no response')
    return listed
  })
  return { protocolVersion, tools: toolDescriptors.map(tool => tool.name), toolDescriptors }
}
