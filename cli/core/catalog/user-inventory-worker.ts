// LOCKED: false
import assert from 'node:assert/strict'
import {parentPort, workerData} from 'node:worker_threads'
import {verifyUserInventoryRows} from './user-inventory.js'

/** 数据：本次读取快照的一段；算法：逐条执行原重建校验，不读取库存、不写入文件、不保留跨调用结果。 */
assert(parentPort && Array.isArray(workerData?.entries) && workerData.entries.length > 0 && workerData.entries.length <= 10000, 'invalid inventory validation worker input')
verifyUserInventoryRows(workerData.entries)
parentPort.postMessage(true)
