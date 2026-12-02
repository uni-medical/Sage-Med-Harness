/** Bundled catalog + quality data access (Host side). */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { fiveDimensionView } from './quality-view.js'
import { decodeAtlas } from './atlas.js'

const PKG_DIR = path.dirname(fileURLToPath(import.meta.url)) // <pkg>/lib

export class Catalog {
  constructor(dataDir) {
    this.dataDir = dataDir
    try { this.atlas = decodeAtlas(JSON.parse(fs.readFileSync(path.join(dataDir, 'atlas.json'), 'utf8'))) } catch (err) { this.atlas = null; console.warn('[qingnang] atlas unavailable:', err.message) }
    const catalog = JSON.parse(fs.readFileSync(path.join(dataDir, 'catalog.json'), 'utf8'))
    this.meta = catalog.meta
    this.entries = catalog.entries
    this.byId = new Map(this.entries.map(e => [e.id, e]))
    const quality = JSON.parse(fs.readFileSync(path.join(dataDir, 'quality.json'), 'utf8'))
    this.quality = quality
    this.evalTasks = JSON.parse(fs.readFileSync(path.join(dataDir, 'eval-tasks.json'), 'utf8'))
    try { this.provenance = JSON.parse(fs.readFileSync(path.join(dataDir, 'meta.json'), 'utf8')) } catch { this.provenance = null }
  }

  row(id) { return this.byId.get(id) ?? null }

  /** Detail = catalog row + quality evidence (no zero-filling). */
  detail(id) {
    const row = this.byId.get(id)
    if (!row) return null
    const q = this.quality[id] ?? null
    return { ...row, quality: q ?? {} }
  }

  /** Materials windows: overview / capabilities / quality / verification.
   * Unicode code-point windows, small default.
   * `quality` carries the full evidence profile (static 12-domain, LLM judge 6-dim,
   * install observation) — the payload the removed qingnang_detail tool used to expose. */
  materials(id, section = 'overview', offset = 0, limit = 1200) {
    const d = this.detail(id)
    if (!d) return null
    const clamp = (s, n) => Array.from(String(s ?? '')).slice(offset, offset + n).join('')
    if (section === 'overview') {
      return {
        section, id,
        name: d.name, type: d.type, provider: d.provider,
        trust: d.trust, stars: d.stars,
        description: clamp(d.desc, limit),
        categories: d.categories, tags: d.tags,
        install: d.install, source: { repo: d.repo, revision: d.revision },
        verification: d.verification,
        qualityFlags: { static: d.qs, judge: d.qj, install: d.qi },
      }
    }
    if (section === 'capabilities') {
      return { section, id, capabilities: d.caps ?? [] }
    }
    if (section === 'quality') {
      const q = d.quality ?? {}
      return {
        section, id, componentId: d.componentId,
        static: q.static ?? null,
        judge: q.judge ?? null,
        installObservation: q.installObservation ?? null,
        verificationEvidence: q.verificationEvidence ?? [],
        fiveDimension: fiveDimensionView(q, d) ?? null,
        note: '缺失不补零；Judge 六维书面理由保存在目录 merged-all.json.gz，未内嵌；fiveDimension 是静态域映射+安装观察的派生解释，非新增评分',
      }
    }
    if (section === 'verification') {
      const q = d.quality ?? {}
      return {
        section, id,
        verificationEvidence: q.verificationEvidence ?? [],
        staticAudit: q.static ? { score: q.static.score, scoringVersion: q.static.scoringVersion, domainScores: q.static.domainScores } : null,
        note: 'raw source documents are reachable via med_cli inspect/ neighbors (dependencyGuidance.sourceDocuments counted, not embedded)',
      }
    }
    return { section: 'unknown', error: 'section must be overview | capabilities | quality | verification' }
  }

  /** Featured high-star rows for the ecology view. */
  featured(n = 24) {
    return [...this.entries]
      .filter(e => typeof e.stars === 'number' && e.trust !== 'candidate')
      .sort((a, b) => (b.stars - a.stars) || a.id.localeCompare(b.id))
      .slice(0, n)
      .map(e => e.id)
  }
}

export function defaultDataDir() { return path.join(PKG_DIR, '..', 'data') }
