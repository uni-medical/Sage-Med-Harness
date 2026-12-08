/** One lazy query worker per server lifecycle; relations stay in the Host. */
import { Worker } from 'node:worker_threads'
import { resolve } from 'node:path'
import { createTaskRetrieval, taskError, validateTaskQuery, validateTaskLimit } from './task-retrieval.js'
import { cliSetupError } from './cli-readiness.js'

export function createHostedTaskRetrieval(cfg, catalog, options = {}, { createWorker = (url, settings) => new Worker(url, settings), queryTimeoutMs } = {}) {
  if (queryTimeoutMs !== undefined && (!Number.isSafeInteger(queryTimeoutMs) || queryTimeoutMs < 1)) throw new RangeError('Invalid query deadline')
  const local = createTaskRetrieval(cfg, catalog, options), pending = new Map()
  let worker, sequence = 0, disposed = false
  const unavailable = () => taskError(503, '本地检索暂不可用，请重试')
  const fail = (connection, error = unavailable()) => {
    if (connection !== worker) return
    worker = undefined
    for (const call of pending.values()) { clearTimeout(call.timer); call.reject(error) }
    pending.clear()
    try { Promise.resolve(connection.terminate()).catch(() => {}) } catch { /* Already stopped. */ }
  }
  function connect() {
    if (worker) return worker
    const connection = createWorker(new URL('./task-query-worker.js', import.meta.url), {
      workerData: { catalogDir: resolve(cfg.catalogDir), ...(options.inventoryRoot === undefined ? {} : { inventoryRoot: resolve(options.inventoryRoot) }) },
      execArgv: [], name: 'dsh-med-local-query',
      // Desktop's inherited disk compilation cache can make this small worker
      // wait on unrelated Host cache I/O. Keep the override local to the worker.
      env: { ...process.env, NODE_DISABLE_COMPILE_CACHE: '1' },
    })
    worker = connection
    connection.on('message', message => {
      if (connection !== worker) return
      const call = pending.get(message?.id)
      if (!call || typeof message.ok !== 'boolean') { fail(connection); return }
      pending.delete(message.id)
      clearTimeout(call.timer)
      if (!pending.size) connection.unref()
      if (message.ok) call.resolve(message.value)
      else {
        const error = taskError(Number.isInteger(message.error?.status) ? message.error.status : 503, String(message.error?.message || '本地检索暂不可用，请重试'))
        if (message.error?.code === 'DSH_MED_CLI_UNAVAILABLE') error.code = message.error.code
        call.reject(error)
      }
    })
    connection.on('error', () => fail(connection))
    connection.on('exit', () => fail(connection))
    connection.unref()
    return connection
  }
  async function invoke(method, args) {
    if (disposed || pending.size >= 64) throw unavailable()
    if (typeof cfg.catalogDir !== 'string' || !cfg.catalogDir.trim()) throw cliSetupError()
    let connection
    try { connection = connect() } catch { throw unavailable() }
    return new Promise((resolve, reject) => {
      const id = ++sequence
      // Match the existing UI read deadlines. A live but stuck native call
      // must not retain all queue slots forever after clients have left.
      const timer = setTimeout(() => fail(connection, taskError(504, '本地检索超时，请重试')), queryTimeoutMs ?? (method === 'plan' ? 8000 : method === 'warmup' ? 60000 : 30000))
      pending.set(id, { resolve, reject, timer }); connection.ref()
      try { connection.postMessage({ id, method, args }) } catch { fail(connection) }
    })
  }
  return { ...local,
    async warmup() { return invoke('warmup', []) },
    async plan(raw) { return invoke('plan', [validateTaskQuery(raw)]) },
    async retrieve(raw, limit = '10') { return invoke('retrieve', [validateTaskQuery(raw), validateTaskLimit(limit)]) },
    dispose() { if (disposed) return; disposed = true; if (worker) fail(worker) },
  }
}
