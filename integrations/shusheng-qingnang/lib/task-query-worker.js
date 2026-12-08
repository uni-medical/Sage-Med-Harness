/** Read-only query execution. No model, component startup, or Profile writes. */
import { parentPort, workerData } from 'node:worker_threads'
import { createTaskRetrieval, taskError } from './task-retrieval.js'

const service = createTaskRetrieval({ catalogDir: workerData.catalogDir }, {}, { inventoryRoot: workerData.inventoryRoot })
parentPort.on('message', async request => {
  const { id, method, args } = request || {}
  if (!Number.isSafeInteger(id) || id < 1) return
  try {
    if (!['plan', 'retrieve', 'warmup'].includes(method) || !Array.isArray(args)) throw taskError(400, 'Invalid local query request')
    const value = await (method === 'plan' ? service.queryPlan(...args) : method === 'warmup' ? service.warmup() : service.retrieve(...args))
    parentPort.postMessage({ id, ok: true, value })
  } catch (error) {
    parentPort.postMessage({ id, ok: false, error: { message: String(error?.message || 'Local query failed'),
      ...(Number.isInteger(error?.status) ? { status: error.status } : {}),
      ...(error?.code === 'DSH_MED_CLI_UNAVAILABLE' ? { code: error.code } : {}) } })
  }
})
