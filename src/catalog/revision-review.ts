// LOCKED: false

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { CatalogRevisionMismatch, EntryIndex } from '../entry/entry-index.js'
import type { ComponentType } from './marketplace-types.js'
import { stableJson } from '../shared/stable-json.js'

const TYPES: ComponentType[] = ['dsh-plugin', 'skill', 'mcp', 'cli']
const REVISION = /^[a-f0-9]{40}$/
const DIGEST = /^sha256:[a-f0-9]{64}$/
const DATE = /^\d{4}-\d{2}-\d{2}$/

export type RevisionReviewAction = 'approve' | 'defer' | 'reject'
export type RevisionReviewStatus = 'pending' | 'approved-awaiting-catalog-update' | 'deferred' | 'rejected'

export interface RevisionReviewDecision {
  installTarget: string
  componentId: string
  catalogRevision: string
  inventoryRevision: string
  action: RevisionReviewAction
  reviewer: string
  reviewedAt: string
  evidence: string[]
}

export interface RevisionReviewItem extends CatalogRevisionMismatch {
  type: ComponentType
  compareUrl: string
  status: RevisionReviewStatus
  decision?: RevisionReviewDecision
}

export interface RevisionReviewCounts {
  currentMismatches: number
  affectedEntries: number
  byType: Record<ComponentType, { mismatches: number; affectedEntries: number }>
  byStatus: Record<RevisionReviewStatus, number>
  inactiveDecisions: number
}

export interface RevisionReviewReport {
  schemaVersion: 1
  artifact: 'dsh-med-revision-review'
  generatedFrom: {
    inventoryDigest: string
    catalogSourceDigest: string
    entryDigest: string
    decisionsDigest: string
  }
  counts: RevisionReviewCounts
  items: RevisionReviewItem[]
  inactiveDecisions: RevisionReviewDecision[]
}

/** Data: unknown JSON value. Algorithm: require one non-array object at every trust boundary. */
function object(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`)
  return value as Record<string, unknown>
}

/** Data: object and closed field list. Algorithm: fail closed on spelling drift or undeclared policy fields. */
function exactKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new Error(`${label}.${key} is not supported`)
}

/** Data: unknown scalar. Algorithm: normalize one bounded, non-empty line. */
function text(value: unknown, label: string, maxLength = 4096): string {
  if (typeof value !== 'string' || value.trim() === '' || value.trim().length > maxLength || /[\0\r\n]/.test(value)) throw new Error(`${label} must be one bounded non-empty line`)
  return value.trim()
}

/** Data: unknown count. Algorithm: accept only a non-negative safe integer. */
function integer(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) throw new Error(`${label} must be a non-negative integer`)
  return Number(value)
}

/** Data: date token. Algorithm: require both ISO shape and an actual UTC calendar date. */
function date(value: unknown, label: string): string {
  const result = text(value, label, 10)
  const parsed = new Date(`${result}T00:00:00.000Z`)
  if (!DATE.test(result) || Number.isNaN(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== result) throw new Error(`${label} must be a valid YYYY-MM-DD date`)
  return result
}

/** Data: exact old/new revisions. Algorithm: reject floating or non-changing revision pairs. */
function revisions(catalogRevisionRaw: unknown, inventoryRevisionRaw: unknown, label: string): { catalogRevision: string; inventoryRevision: string } {
  const catalogRevision = text(catalogRevisionRaw, `${label}.catalog_revision`, 40)
  const inventoryRevision = text(inventoryRevisionRaw, `${label}.inventory_revision`, 40)
  if (!REVISION.test(catalogRevision) || !REVISION.test(inventoryRevision) || catalogRevision === inventoryRevision) throw new Error(`${label} must bind two different full lowercase Git revisions`)
  return { catalogRevision, inventoryRevision }
}

/** Data: unknown evidence array. Algorithm: retain a small unique list of reviewer-provided audit references. */
function evidence(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 16) throw new Error(`${label} must contain 1 to 16 evidence lines`)
  const result = value.map((item, index) => text(item, `${label}[${index}]`))
  if (new Set(result).size !== result.length) throw new Error(`${label} contains duplicate evidence`)
  return result
}

/** Data: one decision row. Algorithm: bind a human action to one exact target/component/revision tuple. */
function parseDecision(value: unknown, label: string): RevisionReviewDecision {
  const raw = object(value, label)
  exactKeys(raw, ['install_target', 'component_id', 'catalog_revision', 'inventory_revision', 'action', 'reviewer', 'reviewed_at', 'evidence'], label)
  const action = text(raw.action, `${label}.action`) as RevisionReviewAction
  if (!['approve', 'defer', 'reject'].includes(action)) throw new Error(`${label}.action is unsupported`)
  const pair = revisions(raw.catalog_revision, raw.inventory_revision, label)
  return {
    installTarget: text(raw.install_target, `${label}.install_target`),
    componentId: text(raw.component_id, `${label}.component_id`),
    ...pair,
    action,
    reviewer: text(raw.reviewer, `${label}.reviewer`, 200),
    reviewedAt: date(raw.reviewed_at, `${label}.reviewed_at`),
    evidence: evidence(raw.evidence, `${label}.evidence`),
  }
}

/** Data: exact decision tuple. Algorithm: create an unambiguous in-memory key without inventing a public ID. */
function decisionKey(decision: Pick<RevisionReviewDecision, 'installTarget' | 'componentId' | 'catalogRevision' | 'inventoryRevision'>): string {
  return [decision.installTarget, decision.componentId, decision.catalogRevision, decision.inventoryRevision].join('\0')
}

/** Data: human-maintained policy file. Algorithm: validate closed fields, exact revisions, uniqueness, and stable order. */
export function parseRevisionReviewDecisions(raw: unknown): RevisionReviewDecision[] {
  const root = object(raw, 'revision review decisions')
  exactKeys(root, ['_locked', 'schema_version', 'artifact', 'decisions'], 'revision review decisions')
  if (root._locked !== false || root.schema_version !== 1 || root.artifact !== 'dsh-med-revision-review-decisions' || !Array.isArray(root.decisions)) throw new Error('revision review decisions identity is invalid')
  const decisions = root.decisions.map((value, index) => parseDecision(value, `revision review decisions.decisions[${index}]`))
  const keys = decisions.map(decisionKey)
  if (new Set(keys).size !== keys.length) throw new Error('revision review decisions contain duplicate exact tuples')
  if (keys.some((key, index) => index > 0 && keys[index - 1]!.localeCompare(key) >= 0)) throw new Error('revision review decisions must be sorted by exact tuple')
  return decisions
}

/** Data: component identity. Algorithm: recover the one declared product type from the canonical component ID. */
function componentType(componentId: string): ComponentType {
  const matches = TYPES.filter(type => componentId.includes(`:${type}:`))
  if (matches.length !== 1) throw new Error(`revision mismatch has no unique component type: ${componentId}`)
  return matches[0]!
}

/** Data: GitHub repository and an exact revision pair. Algorithm: construct a read-only upstream compare view. */
function compareUrl(repository: string, catalogRevision: string, inventoryRevision: string): string {
  const parsed = new URL(repository)
  if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'github.com' || parsed.username !== '' || parsed.password !== '' || parsed.search !== '' || parsed.hash !== '') throw new Error(`revision review repository is not a plain HTTPS GitHub URL: ${repository}`)
  const segments = parsed.pathname.replace(/^\//, '').replace(/\.git$/, '').split('/')
  if (segments.length !== 2 || segments.some(segment => segment === '')) throw new Error(`revision review repository identity is invalid: ${repository}`)
  return `https://github.com/${segments[0]}/${segments[1]}/compare/${catalogRevision}...${inventoryRevision}`
}

function statusFor(decision: RevisionReviewDecision | undefined): RevisionReviewStatus {
  if (decision === undefined) return 'pending'
  if (decision.action === 'approve') return 'approved-awaiting-catalog-update'
  return decision.action === 'defer' ? 'deferred' : 'rejected'
}

/** Data: active mismatch rows and exact human decisions. Algorithm: join exact tuples, isolate inactive history, and reconcile every aggregate. */
export function buildRevisionReview(entryIndex: EntryIndex, decisionsRaw: unknown): RevisionReviewReport {
  const decisions = parseRevisionReviewDecisions(decisionsRaw)
  const byKey = new Map(decisions.map(decision => [decisionKey(decision), decision]))
  const activeKeys = new Set<string>()
  const items = [...entryIndex.revisionMismatches].sort((left, right) => decisionKey(left).localeCompare(decisionKey(right))).map(mismatch => {
    const key = decisionKey(mismatch)
    activeKeys.add(key)
    const decision = byKey.get(key)
    return {
      ...mismatch,
      type: componentType(mismatch.componentId),
      compareUrl: compareUrl(mismatch.repository, mismatch.catalogRevision, mismatch.inventoryRevision),
      status: statusFor(decision),
      ...(decision === undefined ? {} : { decision }),
    }
  })
  const inactiveDecisions = decisions.filter(decision => !activeKeys.has(decisionKey(decision)))
  const byType = Object.fromEntries(TYPES.map(type => {
    const selected = items.filter(item => item.type === type)
    return [type, { mismatches: selected.length, affectedEntries: selected.reduce((sum, item) => sum + item.affectedEntries, 0) }]
  })) as RevisionReviewCounts['byType']
  const statuses: RevisionReviewStatus[] = ['pending', 'approved-awaiting-catalog-update', 'deferred', 'rejected']
  const byStatus = Object.fromEntries(statuses.map(status => [status, items.filter(item => item.status === status).length])) as RevisionReviewCounts['byStatus']
  const counts: RevisionReviewCounts = {
    currentMismatches: items.length,
    affectedEntries: items.reduce((sum, item) => sum + item.affectedEntries, 0),
    byType,
    byStatus,
    inactiveDecisions: inactiveDecisions.length,
  }
  assert.equal(Object.values(byType).reduce((sum, row) => sum + row.mismatches, 0), counts.currentMismatches)
  assert.equal(Object.values(byStatus).reduce((sum, count) => sum + count, 0), counts.currentMismatches)
  return {
    schemaVersion: 1,
    artifact: 'dsh-med-revision-review',
    generatedFrom: {
      inventoryDigest: entryIndex.provenance.inventoryDigest,
      catalogSourceDigest: entryIndex.provenance.catalogSourceDigest,
      entryDigest: entryIndex.provenance.entryDigest,
      decisionsDigest: decisionsDigest(decisions),
    },
    counts,
    items,
    inactiveDecisions,
  }
}

function decisionJson(decision: RevisionReviewDecision): Record<string, unknown> {
  return {
    install_target: decision.installTarget,
    component_id: decision.componentId,
    catalog_revision: decision.catalogRevision,
    inventory_revision: decision.inventoryRevision,
    action: decision.action,
    reviewer: decision.reviewer,
    reviewed_at: decision.reviewedAt,
    evidence: decision.evidence,
  }
}

/** Data: parsed decisions. Algorithm: hash their canonical public representation for report/policy reconciliation. */
function decisionsDigest(decisions: RevisionReviewDecision[]): string {
  const canonical = { _locked: false, schema_version: 1, artifact: 'dsh-med-revision-review-decisions', decisions: decisions.map(decisionJson) }
  return `sha256:${createHash('sha256').update(stableJson(canonical)).digest('hex')}`
}

/** Data: validated report. Algorithm: project camel-case domain fields to the stable public JSON contract. */
export function revisionReviewJson(report: RevisionReviewReport): Record<string, unknown> {
  return {
    _locked: true,
    schema_version: report.schemaVersion,
    artifact: report.artifact,
    generated_from: {
      inventory_digest: report.generatedFrom.inventoryDigest,
      catalog_source_digest: report.generatedFrom.catalogSourceDigest,
      entry_digest: report.generatedFrom.entryDigest,
      decisions_digest: report.generatedFrom.decisionsDigest,
    },
    counts: {
      current_mismatches: report.counts.currentMismatches,
      affected_entries: report.counts.affectedEntries,
      by_type: Object.fromEntries(TYPES.map(type => [type, {
        mismatches: report.counts.byType[type].mismatches,
        affected_entries: report.counts.byType[type].affectedEntries,
      }])),
      by_status: {
        pending: report.counts.byStatus.pending,
        approved_awaiting_catalog_update: report.counts.byStatus['approved-awaiting-catalog-update'],
        deferred: report.counts.byStatus.deferred,
        rejected: report.counts.byStatus.rejected,
      },
      inactive_decisions: report.counts.inactiveDecisions,
    },
    items: report.items.map(item => ({
      install_target: item.installTarget,
      repository: item.repository,
      component_id: item.componentId,
      type: item.type,
      catalog_revision: item.catalogRevision,
      inventory_revision: item.inventoryRevision,
      affected_entries: item.affectedEntries,
      compare_url: item.compareUrl,
      status: item.status,
      decision: item.decision === undefined ? null : decisionJson(item.decision),
    })),
    inactive_decisions: report.inactiveDecisions.map(decisionJson),
  }
}

/** Data: generated report JSON. Algorithm: parse its closed shape and rebuild all derived fields from an equivalent minimal Entry Index. */
export function parseRevisionReview(raw: unknown): RevisionReviewReport {
  const root = object(raw, 'revision review')
  exactKeys(root, ['_locked', 'schema_version', 'artifact', 'generated_from', 'counts', 'items', 'inactive_decisions'], 'revision review')
  if (root._locked !== true || root.schema_version !== 1 || root.artifact !== 'dsh-med-revision-review' || !Array.isArray(root.items) || !Array.isArray(root.inactive_decisions)) throw new Error('revision review identity is invalid')
  const generated = object(root.generated_from, 'revision review.generated_from')
  exactKeys(generated, ['inventory_digest', 'catalog_source_digest', 'entry_digest', 'decisions_digest'], 'revision review.generated_from')
  const inventoryDigest = text(generated.inventory_digest, 'revision review.generated_from.inventory_digest')
  const catalogSourceDigest = text(generated.catalog_source_digest, 'revision review.generated_from.catalog_source_digest')
  const entryDigest = text(generated.entry_digest, 'revision review.generated_from.entry_digest')
  const decisionsDigestValue = text(generated.decisions_digest, 'revision review.generated_from.decisions_digest')
  if (![inventoryDigest, catalogSourceDigest, entryDigest, decisionsDigestValue].every(value => DIGEST.test(value))) throw new Error('revision review provenance contains an invalid digest')
  const items = root.items.map((value, index) => {
    const label = `revision review.items[${index}]`
    const row = object(value, label)
    exactKeys(row, ['install_target', 'repository', 'component_id', 'type', 'catalog_revision', 'inventory_revision', 'affected_entries', 'compare_url', 'status', 'decision'], label)
    const pair = revisions(row.catalog_revision, row.inventory_revision, label)
    const type = text(row.type, `${label}.type`) as ComponentType
    if (!TYPES.includes(type)) throw new Error(`${label}.type is unsupported`)
    const componentId = text(row.component_id, `${label}.component_id`)
    if (componentType(componentId) !== type) throw new Error(`${label}.type does not match component_id`)
    const repository = text(row.repository, `${label}.repository`)
    const expectedCompareUrl = compareUrl(repository, pair.catalogRevision, pair.inventoryRevision)
    if (row.compare_url !== expectedCompareUrl) throw new Error(`${label}.compare_url is not derived from its exact revisions`)
    const decision = row.decision === null ? undefined : parseDecision(row.decision, `${label}.decision`)
    const itemIdentity = {
      installTarget: text(row.install_target, `${label}.install_target`),
      componentId,
      ...pair,
    }
    if (decision !== undefined && decisionKey(decision) !== decisionKey(itemIdentity)) throw new Error(`${label}.decision does not bind this mismatch`)
    const status = text(row.status, `${label}.status`) as RevisionReviewStatus
    if (status !== statusFor(decision)) throw new Error(`${label}.status does not match its decision`)
    return {
      ...itemIdentity,
      repository,
      affectedEntries: integer(row.affected_entries, `${label}.affected_entries`),
      type,
      compareUrl: expectedCompareUrl,
      status,
      ...(decision === undefined ? {} : { decision }),
    }
  })
  const keys = items.map(decisionKey)
  if (new Set(keys).size !== keys.length || keys.some((key, index) => index > 0 && keys[index - 1]!.localeCompare(key) >= 0)) throw new Error('revision review items must have unique sorted exact tuples')
  const inactiveDecisions = root.inactive_decisions.map((value, index) => parseDecision(value, `revision review.inactive_decisions[${index}]`))
  const inactiveKeys = inactiveDecisions.map(decisionKey)
  const activeKeys = new Set(keys)
  if (new Set(inactiveKeys).size !== inactiveKeys.length || inactiveKeys.some((key, index) => index > 0 && inactiveKeys[index - 1]!.localeCompare(key) >= 0) || inactiveKeys.some(key => activeKeys.has(key))) throw new Error('revision review inactive decisions are duplicated, unsorted, or still active')
  const counts = parseCounts(root.counts, items, inactiveDecisions.length)
  return {
    schemaVersion: 1,
    artifact: 'dsh-med-revision-review',
    generatedFrom: { inventoryDigest, catalogSourceDigest, entryDigest, decisionsDigest: decisionsDigestValue },
    counts,
    items,
    inactiveDecisions,
  }
}

/** Data: serialized counts and parsed rows. Algorithm: recompute every total and reject presentation drift. */
function parseCounts(value: unknown, items: RevisionReviewItem[], inactiveDecisionCount: number): RevisionReviewCounts {
  const raw = object(value, 'revision review.counts')
  exactKeys(raw, ['current_mismatches', 'affected_entries', 'by_type', 'by_status', 'inactive_decisions'], 'revision review.counts')
  const byTypeRaw = object(raw.by_type, 'revision review.counts.by_type')
  exactKeys(byTypeRaw, TYPES, 'revision review.counts.by_type')
  const byType = Object.fromEntries(TYPES.map(type => {
    const row = object(byTypeRaw[type], `revision review.counts.by_type.${type}`)
    exactKeys(row, ['mismatches', 'affected_entries'], `revision review.counts.by_type.${type}`)
    return [type, { mismatches: integer(row.mismatches, `${type}.mismatches`), affectedEntries: integer(row.affected_entries, `${type}.affected_entries`) }]
  })) as RevisionReviewCounts['byType']
  const byStatusRaw = object(raw.by_status, 'revision review.counts.by_status')
  exactKeys(byStatusRaw, ['pending', 'approved_awaiting_catalog_update', 'deferred', 'rejected'], 'revision review.counts.by_status')
  const byStatus: RevisionReviewCounts['byStatus'] = {
    pending: integer(byStatusRaw.pending, 'revision review pending count'),
    'approved-awaiting-catalog-update': integer(byStatusRaw.approved_awaiting_catalog_update, 'revision review approved count'),
    deferred: integer(byStatusRaw.deferred, 'revision review deferred count'),
    rejected: integer(byStatusRaw.rejected, 'revision review rejected count'),
  }
  const result: RevisionReviewCounts = {
    currentMismatches: integer(raw.current_mismatches, 'revision review current mismatch count'),
    affectedEntries: integer(raw.affected_entries, 'revision review affected Entry count'),
    byType,
    byStatus,
    inactiveDecisions: integer(raw.inactive_decisions, 'revision review inactive decision count'),
  }
  const actualByType = Object.fromEntries(TYPES.map(type => {
    const selected = items.filter(item => item.type === type)
    return [type, { mismatches: selected.length, affectedEntries: selected.reduce((sum, item) => sum + item.affectedEntries, 0) }]
  })) as RevisionReviewCounts['byType']
  const statuses: RevisionReviewStatus[] = ['pending', 'approved-awaiting-catalog-update', 'deferred', 'rejected']
  const actualByStatus = Object.fromEntries(statuses.map(status => [status, items.filter(item => item.status === status).length])) as RevisionReviewCounts['byStatus']
  if (result.currentMismatches !== items.length || result.affectedEntries !== items.reduce((sum, item) => sum + item.affectedEntries, 0) || JSON.stringify(result.byType) !== JSON.stringify(actualByType) || JSON.stringify(result.byStatus) !== JSON.stringify(actualByStatus) || result.inactiveDecisions !== inactiveDecisionCount) throw new Error('revision review counts do not reconcile')
  return result
}

/** Data: parsed review and its Entry Index. Algorithm: prove the report covers exactly the current mismatch set and provenance. */
export function assertRevisionReviewMatchesEntryIndex(report: RevisionReviewReport, entryIndex: EntryIndex): void {
  if (report.generatedFrom.inventoryDigest !== entryIndex.provenance.inventoryDigest || report.generatedFrom.catalogSourceDigest !== entryIndex.provenance.catalogSourceDigest || report.generatedFrom.entryDigest !== entryIndex.provenance.entryDigest) throw new Error('revision review provenance does not match the Entry Index')
  const expected = [...entryIndex.revisionMismatches].sort((left, right) => decisionKey(left).localeCompare(decisionKey(right)))
  if (report.items.length !== expected.length) throw new Error('revision review does not cover every current revision mismatch')
  for (let index = 0; index < expected.length; index += 1) {
    const left = report.items[index]!
    const right = expected[index]!
    if (decisionKey(left) !== decisionKey(right) || left.repository !== right.repository || left.affectedEntries !== right.affectedEntries) throw new Error('revision review mismatch facts do not match the Entry Index')
  }
}

/** Data: parsed report and current human decisions. Algorithm: reject a report generated from any other policy snapshot. */
export function assertRevisionReviewMatchesDecisions(report: RevisionReviewReport, decisions: RevisionReviewDecision[]): void {
  if (report.generatedFrom.decisionsDigest !== decisionsDigest(decisions)) throw new Error('revision review provenance does not match the current decisions')
}

function defaultRevisionReviewPath(): string {
  return resolve(dirname(dirname(fileURLToPath(import.meta.url))), '..', 'data', 'candidates', 'revision-review.json')
}

function defaultRevisionReviewDecisionsPath(): string {
  return resolve(dirname(dirname(fileURLToPath(import.meta.url))), '..', 'data', 'sources', 'revision-review-decisions.json')
}

/** Data: optional report path. Algorithm: bound the file and parse all review invariants before returning it. */
export async function loadRevisionReview(path = defaultRevisionReviewPath()): Promise<RevisionReviewReport> {
  const resolved = resolve(path)
  const info = await lstat(resolved)
  if (!info.isFile() || info.isSymbolicLink() || info.size > 4 * 1024 * 1024) throw new Error('revision review must be a regular file no larger than 4 MiB')
  return parseRevisionReview(JSON.parse(await readFile(resolved, 'utf8')))
}

/** Data: optional decision path. Algorithm: bound the policy file and parse exact decision tuples before returning them. */
export async function loadRevisionReviewDecisions(path = defaultRevisionReviewDecisionsPath()): Promise<RevisionReviewDecision[]> {
  const resolved = resolve(path)
  const info = await lstat(resolved)
  if (!info.isFile() || info.isSymbolicLink() || info.size > 4 * 1024 * 1024) throw new Error('revision review decisions must be a regular file no larger than 4 MiB')
  return parseRevisionReviewDecisions(JSON.parse(await readFile(resolved, 'utf8')))
}
