/** Versioned, reusable agent profiles backed by the official agentPreset
 * registry. Each profile = immutable versions + current pointer; the current
 * version is (re)registered as a preset that mounts THIS package in persona
 * scope (personaOnly config), so profiles need no external packages. */
import path from 'node:path'
import { personaText } from './skill-text.js'
import { isRecord } from './legacy-state.js'
import {createLegacyAtomicState} from './atomic-legacy-state.js'

const clone=value=>JSON.parse(JSON.stringify(value))

const slugify = (name) => String(name ?? '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'profile'

function validState(state) {
  if (!isRecord(state) || state.schemaVersion !== 1 || !isRecord(state.profiles)) return false
  return Object.entries(state.profiles).every(([slug, profile]) => {
    if (!isRecord(profile) || profile.id !== `qingnang-creator:${slug}` || typeof profile.name !== 'string'
      || !Number.isSafeInteger(profile.current) || profile.current < 1 || !Array.isArray(profile.versions) || !profile.versions.length) return false
    if (profile.importedHistory !== undefined && !Array.isArray(profile.importedHistory)) return false
    const versions = new Set()
    for (const version of profile.versions) {
      if (!isRecord(version) || !Number.isSafeInteger(version.v) || version.v < 1 || versions.has(version.v)
        || typeof version.persona !== 'string' || !Array.isArray(version.linked)
        || version.linked.some(link => !isRecord(link) || typeof link.id !== 'string')
        || version.savedAt !== undefined && typeof version.savedAt !== 'string') return false
      versions.add(version.v)
    }
    return versions.has(profile.current)
  })
}

export class ProfileStore {
  constructor(storeDir, selfPackageName, options = {}) {
    this.file = path.join(storeDir, 'profiles.json')
    this.selfPackageName = selfPackageName
    this.persistence=createLegacyAtomicState(this.file,{...options,kind:'profile',initialState:()=>({schemaVersion:1,profiles:{}}),validate:validState})
    this.state = this.persistence.read()
    this.presetDisposers = new Map() // slug -> disposer
  }
  save(next = this.state) {
    if(this.unavailable)throw this.unavailable
    try { this.state=this.persistence.commit(next);this.lastSaveWarning=this.persistence.warning() }
    catch(error) {
      try { this.state=this.persistence.read() }
      catch(unavailable) { this.unavailable=unavailable;throw unavailable }
      throw error
    }
  }
  get state() { if(this.unavailable)throw this.unavailable;return this._state }
  set state(value) { this._state=value }
  reload() {
    try { const state=this.persistence.read();this.unavailable=null;this.state=state;return this.state }
    catch(error) { this.unavailable=error;throw error }
  }

  list() {
    return Object.values(this.state.profiles).map(p => ({
      id: p.id, name: p.name, current: p.current,
      versionCount: p.versions.length,
      updatedAt: p.versions[p.versions.length - 1]?.savedAt ?? null,
    }))
  }
  get(slug) { return this.state.profiles[slug] ?? null }
  currentVersion(p) { return p.versions.find(v => v.v === p.current) ?? p.versions[p.versions.length - 1] ?? null }

  create({ slug, name, persona, linked }, importedHistory) {
    const base = slugify(slug || name)
    let s = base, n = 2
    while (this.state.profiles[s]) s = `${base}-${n++}`
    const p = {
      id: `qingnang-creator:${s}`,
      name: String(name ?? slug),
      createdAt: new Date().toISOString(),
      current: 1,
      versions: [{ v: 1, savedAt: new Date().toISOString(), persona: String(persona ?? ''), linked: linked ?? [], source: 'user' }],
      ...(importedHistory===undefined?{}:{importedHistory}),
    }
    const next=clone(this.state)
    Object.defineProperty(next.profiles,s,{value:clone(p),enumerable:true,writable:true,configurable:true})
    this.save(next)
    return this.get(s)
  }

  /** Append a new immutable version; never mutates history. */
  saveVersion(slug, { persona, linked, name }) {
    const next=clone(this.state),p = next.profiles[slug]
    if (!p) throw new Error(`no profile ${slug}`)
    const v = p.versions.reduce((maximum,version)=>Math.max(maximum,version.v),0) + 1
    p.versions.push({ v, savedAt: new Date().toISOString(), persona: String(persona ?? ''), linked: linked ?? [], source: 'user' })
    if (name) p.name = String(name)
    p.current = v
    this.save(next)
    return this.get(slug)
  }

  duplicate(slug) {
    const p = this.get(slug)
    if (!p) throw new Error(`no profile ${slug}`)
    const cur = this.currentVersion(p)
    return this.create({ slug: `${slug}-copy`, name: `${p.name} (copy)`, persona: cur.persona, linked: cur.linked })
  }

  rollback(slug, v) {
    const next=clone(this.state),p = next.profiles[slug]
    if (!p) throw new Error(`no profile ${slug}`)
    if (!p.versions.some(x => x.v === v)) throw new Error(`no version ${v}`)
    p.current = v
    this.save(next)
    return this.get(slug)
  }

  /** Import: never overwrites; creates a fresh slug carrying imported history. */
  import(doc) {
    const name = doc?.name ?? 'imported'
    const slug = String(doc?.id ?? '').replace(/^qingnang-creator:/, '') || undefined
    const versions = Array.isArray(doc?.versions) && doc.versions.length ? doc.versions : [{ v: 1, persona: doc?.persona ?? '', linked: doc?.linked ?? [] }]
    // Imported history and its fresh profile commit together, or neither does.
    return this.create({ slug, name, persona: versions[versions.length - 1].persona, linked: versions[versions.length - 1].linked ?? [] },versions.map(v => ({ ...v, source: 'import' })))
  }

  export(slug) {
    const p = this.get(slug)
    if (!p) throw new Error(`no profile ${slug}`)
    return { qingnangProfile: 1, id: p.id, name: p.name, current: p.current, versions: p.versions, importedHistory: p.importedHistory ?? [] }
  }

  presetDefinition(p) {
    const cur = this.currentVersion(p)
    return {
      id: p.id,
      name: `书生·青囊 · ${p.name}`,
      description: `书生·青囊医学智能体 Profile（当前 v${cur.v}；关联 ${cur.linked?.length ?? 0} 个能力组件）`,
      order: 90,
      plugins: [{
        name: this.selfPackageName,
        config: {
          personaOnly: true,
          persona: personaText(cur.persona, cur.linked),
        },
      }],
    }
  }

  /** (Re)register presets for all profiles; safe to call after every mutation. */
  syncPresets(agentPresets) {
    return this.queuePresetOperation(async () => {
      // Public profile objects remain compatible, but unsaved caller mutations
      // must never become an active preset. Use the last verified disk state.
      this.state
      const state=this.persistence.snapshot()
      await this.disposePresets()
      this.lastSyncError = null
      for (const p of Object.values(state.profiles)) {
        try {
          const d = await agentPresets.register(this.presetDefinition(p))
          if (typeof d === 'function') this.presetDisposers.set(p.id, d)
        } catch (err) {
          this.lastSyncError = String(err?.message ?? err)
        }
      }
    })
  }
  queuePresetOperation(operation) {
    const next = (this.presetOperation ?? Promise.resolve()).then(operation)
    this.presetOperation = next.catch(() => {})
    return next
  }
  async disposePresets() {
    for (const d of this.presetDisposers.values()) { try { await d() } catch { /* noop */ } }
    this.presetDisposers.clear()
  }
  dispose() {
    return this.queuePresetOperation(() => this.disposePresets())
  }
}
