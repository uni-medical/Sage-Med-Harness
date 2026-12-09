// LOCKED: false
import {parseEntryHarness, type EntryHarness} from '../create/entry-harness.js'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {link, mkdir, unlink, writeFile} from 'node:fs/promises'
import {dirname, join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {assertIntakePath, readIntakeFile} from '../../core/shared/fs-lock.js'
import {PACKAGE_ROOT} from '../../core/shared/paths.js'
import {snapshotDigest} from '../../core/shared/snapshot-digest.js'
import {my_logger} from '../../core/shared/my-logger.js'
import {isHarnessRole} from '../create/entry-harness.js'
import type {SearchSnapshot, SearchFilters, SearchEntry} from './search-cli.js'

export interface SearchRecordBody {
  schemaVersion: 2; kind: 'dsh-med-search-record'; query: string
  filters: SearchFilters; dataSnapshotId: string; sources: SearchSnapshot['sources']
  candidates: Array<{entryId: string; source: unknown; capabilityIds: string[]; score: number}>
}
export interface SearchRecord extends SearchRecordBody {
  _locked: boolean; queryId: string; digest: string; createdAt: string
}
const idPattern = /^q-[a-f0-9]{20}$/
/** 数据：安装包位置；算法：固定保存查询记录，不受 cwd 影响。 */
export const defaultSearchRecordDirectory = (): string => resolve(PACKAGE_ROOT, 'runs/search/queries')
/** 数据：外部编号；算法：限定为固定 ID 格式，拒绝路径和模糊匹配。 */
export function assertSearchId(id: string): void {assert(idPattern.test(id), 'invalid search ID; expected q- followed by 20 hexadecimal characters')}

/** Match the requested slot and native replacement set before truncating search results. */
function matchesHarness(entry: SearchEntry, requested?: EntryHarness): boolean {
  if (!requested) return true
  const current = entry.harness
  if ((current?.role ?? 'environment') !== requested.role) return false
  const actual = current?.replaces ?? [], wanted = requested.replaces ?? []
  return actual.length === wanted.length && wanted.every(name => actual.includes(name))
}
export function matchesSearchFilters(entry: SearchEntry, filters: SearchFilters): boolean {
  return matchesHarness(entry, filters.harness) &&
    (!filters.role || (entry.harness?.role ?? 'environment') === filters.role) &&
    (!filters.source || (entry.inventoryOrigin?.kind ?? 'native') === filters.source) &&
    (!filters.types?.length || filters.types.includes(entry.type))
}

/** 数据：query、快照与受限匹配集合；算法：保存候选及来源，编号绑定本次实际保留的集合。 */
export function createSearchRecord(snapshot: SearchSnapshot, query: string, filters: SearchFilters, rows: Array<SearchEntry & {match: {score: number; capabilityIds: string[]}}>): SearchRecord {
  const body: SearchRecordBody = {schemaVersion: 2, kind: 'dsh-med-search-record', query, filters: structuredClone(filters), dataSnapshotId: snapshot.snapshotId, sources: structuredClone(snapshot.sources), candidates: rows.map(row => ({entryId: row.id, source: structuredClone(row.source), capabilityIds: [...row.match.capabilityIds], score: row.match.score}))}
  const digest = snapshotDigest(body)
  return parseSearchRecord({_locked: false, ...body, queryId: 'q-' + digest.slice(0, 20), digest, createdAt: new Date().toISOString()})
}

/** 数据：磁盘 JSON；算法：校验结构、唯一候选及内容摘要，不把本地搜索记录解释为运行证明。 */
export function parseSearchRecord(raw: unknown): SearchRecord {
  assert(raw && typeof raw === 'object' && !Array.isArray(raw), 'invalid search record')
  const row = raw as SearchRecord
  assert(typeof row._locked === 'boolean' && row.schemaVersion === 2 && row.kind === 'dsh-med-search-record', '查询记录格式不支持，请重新执行 search')
  assertSearchId(row.queryId)
  assert(typeof row.query === 'string' && row.query === row.query.trim() && row.query.length >= 2 && row.query.length <= 1200 && !/[\u0000-\u001f\u007f-\u009f]/.test(row.query), 'invalid search record query')
  assert(typeof row.createdAt === 'string' && Number.isFinite(Date.parse(row.createdAt)) && /^[a-f0-9]{64}$/.test(row.digest) && /^[a-f0-9]{64}$/.test(row.dataSnapshotId), 'invalid search record snapshot, digest or date')
  assert(row.filters && typeof row.filters === 'object' && !Array.isArray(row.filters) && Object.keys(row.filters).every(key => ['types', 'harness', 'source', 'role'].includes(key)), 'invalid search record filters')
  assert(row.filters.role === undefined || isHarnessRole(row.filters.role), 'invalid search record role')
  if (row.filters.harness !== undefined) parseEntryHarness(row.filters.harness)
  assert(row.filters.source === undefined || ['native', 'added'].includes(row.filters.source), 'invalid search record source')
  assert(row.filters.types === undefined || Array.isArray(row.filters.types) && row.filters.types.length <= 4 && row.filters.types.every(type => ['skill', 'mcp', 'cli', 'dsh-plugin'].includes(type)), 'invalid search record types')
  assert(row.sources && typeof row.sources === 'object' && !Array.isArray(row.sources) && Object.values(row.sources).every(value => value === null || typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)), 'invalid search record sources')
  assert(Array.isArray(row.candidates) && row.candidates.length <= 50, 'invalid search record candidates')
  const ids = new Set<string>()
  for (const candidate of row.candidates) {
    assert(candidate && typeof candidate.entryId === 'string' && candidate.entryId.length <= 1200 && /^(mcp|cli|skill|dsh-plugin|entry):/.test(candidate.entryId) && !/[\u0000-\u001f\u007f-\u009f]/.test(candidate.entryId) && !ids.has(candidate.entryId), 'invalid or duplicate search record Entry')
    ids.add(candidate.entryId)
    assert(Number.isFinite(candidate.score) && candidate.score >= 0 && Array.isArray(candidate.capabilityIds) && candidate.capabilityIds.every(id => typeof id === 'string' && /^cap:[a-f0-9]{40}$/.test(id)), 'invalid search record candidate match')
  }
  const {_locked: _lock, queryId: _id, digest: _digest, createdAt: _date, ...body} = row
  assert(snapshotDigest(body) === row.digest && row.queryId === 'q-' + row.digest.slice(0, 20), 'search record content digest mismatch')
  return row
}

/** 数据：本地检索记录；算法：暂存后以不可覆盖的硬链接原子发布，重复读取已有记录，保留锁定文件。 */
export async function saveSearchRecord(record: SearchRecord, directory = defaultSearchRecordDirectory()): Promise<SearchRecord> {
  parseSearchRecord(record); directory = resolve(directory); await assertIntakePath(directory); await mkdir(directory, {recursive: true}); await assertIntakePath(directory)
  const target = join(directory, record.queryId + '.json'), temporary = join(directory, '.' + record.queryId + '.' + randomUUID() + '.tmp')
  const text = JSON.stringify(record, null, 2) + '\n'; assert(Buffer.byteLength(text) <= 32 * 1024 * 1024, 'search record exceeds 32 MiB')
  try {
    await writeFile(temporary, text, {flag: 'wx'})
    try {await assertIntakePath(target); await link(temporary, target)}
    catch (error) {if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; const existing = await loadSearchRecord(record.queryId, directory); assert(existing.digest === record.digest, 'search ID collision'); return existing}
    new my_logger('search').info('recorded', {queryId: record.queryId, candidates: record.candidates.length})
    return record
  } finally {await unlink(temporary).catch(error => {if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error})}
}

/** 数据：查询编号；算法：只读取固定目录中的原子记录，验证编号和来源摘要。 */
export async function loadSearchRecord(id: string, directory = defaultSearchRecordDirectory()): Promise<SearchRecord> {
  assertSearchId(id)
  const bytes = await readIntakeFile(join(resolve(directory), id + '.json'), true, 32 * 1024 * 1024)
  assert(bytes, 'unknown search ID: ' + id + '; run search QUERY first')
  const record = parseSearchRecord(JSON.parse(bytes.toString('utf8')))
  assert(record.queryId === id, 'search record ID differs from filename'); return record
}

/** 数据：保存记录和当前快照；算法：拒绝来源、QA、编辑策略或候选版本变化，要求重新检索。 */
export function assertSearchRecordCurrent(record: SearchRecord, snapshot: SearchSnapshot): void {
  parseSearchRecord(record)
  assert(record.dataSnapshotId === snapshot.snapshotId && snapshotDigest(record.sources) === snapshotDigest(snapshot.sources), 'search record is stale; repeat the query to get a current search ID')
  const entries = new Map(snapshot.entries.map(entry => [entry.id, entry]))
  for (const candidate of record.candidates) {
    const entry = entries.get(candidate.entryId)
    assert(entry?.trust === 'formal' && entry.searchable && !entry.planned && snapshotDigest(entry.source) === snapshotDigest(candidate.source) && candidate.capabilityIds.every(id => entry.capabilities.some(capability => capability.id === id)), 'search candidate changed, is not Formal or excluded; repeat the query: ' + candidate.entryId)
    assert(matchesSearchFilters(entry, record.filters), 'search candidate is outside its recorded filters: ' + candidate.entryId)
  }
}
