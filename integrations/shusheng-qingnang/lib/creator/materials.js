import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { ensure, safeRelative } from './contracts.js'
import { ensureDirectory, guardPath } from './paths.js'

export const MATERIAL_LIMIT = 32 * 1024 * 1024
const TOTAL_LIMIT = 100 * 1024 * 1024
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const reserved = new Set(['events.jsonl', 'result.json', 'materials.json'])

export function readMaterialSnapshot(snapshotId, manifest, root) {
  ensure(typeof snapshotId === 'string' && /^[a-zA-Z0-9_-]{1,120}$/.test(snapshotId), 'Invalid material snapshot id')
  ensure(Array.isArray(manifest) && manifest.length <= 100, 'Invalid material manifest')
  let total = 0
  return manifest.map(item => {
    const snapshot = path.join(root, 'task-inputs', snapshotId, safeRelative(item.name))
    guardPath(snapshot, root)
    const info = fs.statSync(snapshot)
    ensure(info.isFile() && info.size === item.size && info.size <= MATERIAL_LIMIT, 'Previous material snapshot changed')
    total += info.size; ensure(total <= TOTAL_LIMIT, 'Material snapshot exceeds 100 MiB limit')
    const bytes = fs.readFileSync(snapshot)
    ensure(sha256(bytes) === item.sha256, 'Previous material snapshot changed')
    return { name: item.name, bytes, source: item.source }
  })
}

export function writeMaterialCopies(items, directory, root, { allowResume = false } = {}) {
  ensureDirectory(directory, root)
  for (const item of items) {
    const target = path.join(directory, safeRelative(item.name))
    ensureDirectory(path.dirname(target), root); guardPath(target, root)
    try {
      fs.writeFileSync(target, item.bytes, { flag: 'wx' })
    } catch (error) {
      if (!allowResume || error?.code !== 'EEXIST') throw error
      const info = fs.lstatSync(target)
      ensure(info.isFile() && !info.isSymbolicLink(), 'Existing material snapshot path is not a regular file')
      const existingBytes = fs.readFileSync(target)
      if (sha256(existingBytes) !== sha256(item.bytes)) {
        fs.writeFileSync(target, item.bytes)
      }
    }
  }
  return items.map(item => ({ name: item.name, size: item.bytes.length, sha256: sha256(item.bytes), source: item.source }))
}

export function snapshotMaterials(items, snapshotId, root, options = {}) {
  ensure(/^[a-zA-Z0-9_-]{1,120}$/.test(snapshotId), 'Invalid material snapshot id')
  return writeMaterialCopies(items, path.join(root, 'task-inputs', snapshotId), root, options)
}

/** Reads are supplied by the owning Agent's native FS, never arbitrary Host IO. */
export async function prepareMaterials(task, prior, exec, root) {
  const pending = new Map()
  function add(name, bytes, source) {
    safeRelative(name)
    const key = name.toLowerCase()
    ensure(!reserved.has(key.split('/')[0]), 'Task material uses a reserved receipt path')
    ensure(Buffer.isBuffer(bytes) || bytes instanceof Uint8Array, 'Native material reader must return bytes')
    ensure(bytes.byteLength <= MATERIAL_LIMIT, 'Material exceeds 32 MiB limit; supply a smaller selected input')
    pending.set(key, { name, bytes: Buffer.from(bytes), source })
    ensure(pending.size <= 100 && [...pending.values()].reduce((n, item) => n + item.bytes.length, 0) <= TOTAL_LIMIT, 'Task materials exceed count or 100 MiB limit')
  }
  if (prior?.materials) for (const item of readMaterialSnapshot(prior.id, prior.materials, root))
    add(item.name, item.bytes, { kind: 'prior-task', runId: prior.id })
  const supplied = new Set()
  function fresh(name) { const key = name.toLowerCase(); ensure(!supplied.has(key), 'Duplicate task material name'); supplied.add(key) }
  for (const [name, text] of Object.entries(task.files ?? {})) {
    fresh(name); add(name, Buffer.from(text, 'utf8'), { kind: 'inline-text' })
  }
  const attachments = task.attachments ?? []
  ensure(Array.isArray(attachments) && attachments.length <= 100, 'Invalid task attachments')
  for (const item of attachments) {
    ensure(item && typeof item === 'object' && Object.keys(item).every(k => ['path', 'name', 'sha256'].includes(k)), 'Invalid attachment descriptor')
    ensure(typeof item.path === 'string' && item.path.trim() && item.path.length <= 4096 && !/[\x00-\x1f]/.test(item.path), 'Invalid attachment source path')
    safeRelative(item.name); fresh(item.name)
    ensure(item.sha256 === undefined || /^[a-f0-9]{64}$/i.test(item.sha256), 'Invalid attachment SHA-256')
    ensure(typeof exec.readMaterial === 'function', 'Attachment transfer requires the owning Agent native filesystem')
    exec.signal?.throwIfAborted()
    const bytes = await exec.readMaterial(item.path, MATERIAL_LIMIT)
    add(item.name, bytes, { kind: 'native-fs', path: item.path })
    if (item.sha256) ensure(sha256(bytes) === item.sha256.toLowerCase(), 'Attachment SHA-256 mismatch')
  }
  const items = [...pending.values()]
  ensure(items.length <= 100, 'Too many task materials')
  ensure(items.reduce((n, item) => n + item.bytes.length, 0) <= TOTAL_LIMIT, 'Task materials exceed 100 MiB limit')
  const names = [...pending.keys()]
  for (const name of names) ensure(!names.some(other => other !== name && other.startsWith(name + '/')), 'Task material file/directory collision')
  return items
}

/** Preserve exact input snapshots separately from the child-writable task directory. */
export function stageMaterials(items, cwd, runId, root, workingRoot = root) {
  const manifest = writeMaterialCopies(items, cwd, workingRoot)
  snapshotMaterials(items, runId, root)
  const target = guardPath(path.join(cwd, 'materials.json'), workingRoot)
  fs.writeFileSync(target, JSON.stringify({ materials: manifest, meaning: 'Transferred bytes, not evidence of model perception or correctness.' }, null, 2), { flag: 'wx' })
  return manifest
}
