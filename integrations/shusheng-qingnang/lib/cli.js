/** DSH-Med CLI invocation wrapper (Host side).
 * All plugin tool activity goes through the real CLI — no simulated results. */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readdir, realpath, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import {cliSetupError} from './cli-readiness.js'
import {inventoryScope,assertInventoryPaths,inventoryEnvironment} from './inventory-scope.js'

// Same default as sagemed-cli: user data lives outside the package so plugin updates keep it.
const defaultInventoryRoot = () => process.env.DSH_MED_USER_INVENTORY || join(homedir(), '.dsh-med', 'user-inventory')

const execFileP = promisify(execFile)

// Tiny TTL+LRU memo for read-only relations, scoped by executable, arguments,
// catalog files and user overlays. It caches observations, never capability use.
const MEMO_MAX = 256
const MEMO_TTL_MS = 15 * 60 * 1000
const memo = new Map()

async function relationCacheKey(cfg, argv) {
  const catalog = resolve(cfg.catalogDir), cli = await realpath(join(catalog, 'dist', 'dsh-med.js'))
  const capabilities = join(catalog, 'data', 'capabilities')
  const names = await readdir(capabilities).catch(error => { if (error.code === 'ENOENT') return []; throw error })
  const scope=inventoryScope(cfg.inventoryRoot??defaultInventoryRoot())
  const inventory = scope.user
  const files = [cli, join(catalog, 'data', 'entry-index.json'), join(catalog, 'data', 'standardization', 'entries.jsonl'),
    join(catalog, 'data', 'entry-qa-policy.json'), join(catalog, 'data', 'entry-support.json'),
    join(inventory, 'index.json'),join(scope.formal,'index.json'),scope.policy,
    ...names.filter(name => name.endsWith('.json')).sort().map(name => join(capabilities, name))]
  const inputs = await Promise.all(files.map(async path => {
    try { const info = await stat(path, { bigint: true }); return [path, String(info.ino), String(info.size), String(info.mtimeNs)] }
    catch (error) { if (error.code === 'ENOENT') return [path, null]; throw error }
  }))
  return JSON.stringify({ catalog, cli, argv, inputs })
}

function memoGet(key) {
  const e = memo.get(key)
  if (!e) return undefined
  if (Date.now() - e.at > MEMO_TTL_MS) { memo.delete(key); return undefined }
  memo.delete(key); memo.set(key, e) // refresh recency (LRU)
  return e.value
}

function memoSet(key, value) {
  if (memo.size >= MEMO_MAX) {
    const oldest = memo.keys().next().value
    if (oldest !== undefined) memo.delete(oldest)
  }
  memo.set(key, { at: Date.now(), value })
}

export class CliError extends Error {
  constructor(message, { exitCode, stderr } = {}) {
    super(message)
    this.name = 'CliError'
    this.exitCode = exitCode
    this.stderr = stderr
  }
}

/** Run the native CLI and parse its structured non-TTY output.
 * The CLI sometimes exits non-zero while still printing a valid JSON document.
 * Accept that only after an ordinary exit, never after cancellation or a kill. */
export async function runCli(cfg, args, { timeoutMs = 120000, signal } = {}) {
  if (typeof cfg.catalogDir !== 'string' || !cfg.catalogDir.trim()) throw cliSetupError()
  const scope=inventoryScope(cfg.inventoryRoot??defaultInventoryRoot())
  await assertInventoryPaths(scope)
  const finalArgs = [...args]
  // Native search owns its non-TTY JSON format and rejects --json. Other
  // directory commands retain their explicit format option.
  if (finalArgs[0] !== 'search' && !finalArgs.includes('--json')) finalArgs.push('--json')
  signal?.throwIfAborted()
  // Relation IDs alone do not identify a catalog or its mutable user overlay.
  // Scope reuse to the actual executable, full argv and current local inputs.
  const cmd = finalArgs[0]
  const cacheable = cmd === 'relations' && finalArgs.length >= 2
  // Cache metadata is an optimization. If it cannot be read, let the native
  // invocation return its ordinary result or CliError instead of a stat error.
  const ckey = cacheable ? await relationCacheKey(cfg, finalArgs).catch(() => null) : null
  signal?.throwIfAborted()
  if (ckey) {
    const hit = memoGet(ckey)
    if (hit !== undefined) return hit
  }
  try {
    const { stdout } = await execFileP(process.execPath, ['dist/dsh-med.js', ...finalArgs], {
      cwd: cfg.catalogDir,
      env:inventoryEnvironment(scope),
      maxBuffer: 96 * 1024 * 1024,
      timeout: timeoutMs,
      signal,
      windowsHide: true,
    })
    signal?.throwIfAborted()
    const parsed = JSON.parse(stdout)
    if (ckey) memoSet(ckey, parsed)
    return parsed
  } catch (err) {
    signal?.throwIfAborted()
    const stdout = err.stdout ?? ''
    const exited = Number.isInteger(err.code) && !err.killed && !err.signal
    if (exited && (stdout.trim().startsWith('{') || stdout.trim().startsWith('['))) {
      try { return JSON.parse(stdout) } catch { /* fall through */ }
    }
    throw new CliError(`DSH-Med CLI failed: ${err.message}`, { exitCode: err.code, stderr: (err.stderr ?? '').slice(0, 400) })
  }
}

/** search --json → compact rows for model consumption. */
export async function cliSearch(cfg, { query, type, limit = 8, signal }) {
  // The top-level search command persists records in the source checkout.
  // query --action is the native read-only directory interface.
  const action = { kind: 'search', query, limit: Math.max(1, Math.min(30, type ? limit * 3 : limit)), maxBytes: 32768 }
  const args = ['query', query, '--action', JSON.stringify(action)]
  const res = await runCli(cfg, args, { timeoutMs: 60000, signal })
  if (res.items?.some(item => item.kind !== 'record')) throw new CliError('Search page is fragmented; inspect the selected Entry with med_cli and the native pagination options')
  const rows = (res.items ?? []).filter(item => item.kind === 'record').map(item => item.value).filter(row => !type || row.type === type).slice(0, limit)
  return rows.map(r => ({
    id: r.entryId,
    name: r.standardized?.name ?? r.name ?? null,
    type: r.type ?? null,
    provider: r.provider ?? null,
    stars: r.popularity?.kind === 'stars' ? r.popularity.value : null,
    description: String(r.descriptionPreview ?? '').slice(0, 200),
    installability: r.installability ?? null,
    requiresAllowUnreviewed: !!r.requiresAllowUnreviewed,
    searchScore: typeof r.ranking?.score === 'number' ? Math.round(r.ranking.score * 100) / 100 : null,
    executable: false, runtimeVerified: false,
  }))
}

/** relations --json → compact neighbor summary (the full payload is huge). */
export async function cliRelations(cfg, { id, signal }) {
  const res = await runCli(cfg, ['relations', id], { timeoutMs: 180000, signal })
  const out = {
    entry: null,
    capabilities: [],
    relations: [],
    unresolvedCount: 0,
    proposedDependencies: [],
    companions: [],
    compositionCandidates: 0,
    sourceDocumentCount: 0,
    runtimeVerified: false,
    executable: false,
    notice: null,
  }
  const impl = res.implementation ?? null
  if (impl) out.entry = { id: impl.id ?? null, name: impl.name ?? null, type: impl.type ?? null, semanticId: impl.semanticId ?? null }
  out.capabilities = (res.capabilities ?? []).slice(0, 12).map(c => (typeof c === 'string' ? c : (c.id ?? c.capabilityId ?? JSON.stringify(c).slice(0, 120))))
  out.relations = (res.relations ?? []).slice(0, 20).map(r => ({
    id: r.id ?? null, from: r.from ?? null, to: r.to ?? null, type: r.type ?? null, condition: r.condition ?? null,
    evidenceKind: r.evidence?.kind ?? null,
    evidenceQuote: String(r.evidence?.quote ?? '').slice(0, 160),
    integrityStatus: r.evidenceTrace?.integrityStatus ?? null,
  }))
  out.unresolvedCount = Array.isArray(res.unresolved) ? res.unresolved.length : 0
  const dg = res.dependencyGuidance
  if (dg) {
    out.proposedDependencies = (dg.proposedDependencies ?? []).slice(0, 10).map(d => ({
      id: d.id ?? null, targetId: d.targetId ?? null, toolHint: d.toolHint ?? null,
      relation: d.relation ?? null, dependencyKind: d.dependencyKind ?? null, necessity: d.necessity ?? null,
      condition: d.condition ?? null, evidenceCommand: d.evidenceCommand ?? null,
      reason: String(d.reason ?? '').slice(0, 200),
    }))
    out.companions = (dg.companions ?? []).slice(0, 10)
    out.analysisStatus = dg.analysisStatus ?? null
    out.executable = !!dg.executable
    out.runtimeVerified = !!dg.runtimeVerified
    out.notice = dg.notice ? String(dg.notice).slice(0, 200) : null
  }
  const iface = res.interface
  if (iface?.contract) {
    out.interface = {
      channel: iface.contract.channel ?? null,
      inputs: iface.contract.inputs ?? null,
      outputs: iface.contract.outputs ?? null,
      gaps: (iface.contract.gaps ?? []).slice(0, 6),
      extraction: iface.contract.extraction ?? null,
    }
    out.runtimeVerified = out.runtimeVerified || !!iface.runtimeVerified
  }
  if (Array.isArray(res.compositionCandidates)) out.compositionCandidates = res.compositionCandidates.length
  if (dg?.sourceDocuments) out.sourceDocumentCount = dg.sourceDocuments.length
  return out
}
