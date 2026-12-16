/** 青囊 · Qingnang DSH plugin — host entry.
 * Global mount (bundle patch): tools + webServer + systemPrompt skill section
 * + profile presets. Persona mount (via preset config personaOnly): only the
 * persona system-prompt section, so profiles need no external packages. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Catalog, defaultDataDir } from './lib/catalog.js'
import { registerServer } from './lib/server.js'
import { createMarketLoader } from './lib/market.js'
import { ProfileStore } from './lib/profiles.js'
import { Rsi } from './lib/rsi.js'
import { legacyStateUnavailable } from './lib/legacy-state.js'
import { mountCreatorHost, mountCreatorTools, mountStandardTools } from './lib/creator/host.js'
import { CLI_SETUP_MESSAGE } from './lib/cli-readiness.js'
import { resolveRuntimeDirs } from './lib/runtime-dirs.js'

const PKG_DIR = path.dirname(fileURLToPath(import.meta.url))
const SELF_NAME = JSON.parse(fs.readFileSync(path.join(PKG_DIR, 'package.json'), 'utf8')).name

// `connection` is the host's authenticated browser/API admission service. The data
// routes registered under /api/qingnang-creator are longer than the host's /api
// prefix, so the web server dispatches them to this plugin before the host's own
// gate; the plugin must apply the host's decision itself.
export const inject = ['tools', 'webServer', 'systemPrompt', 'agentPresets', 'fs', 'workingDirectory', 'connection']

export function storeDir(ctx) {
  const profileDir = (typeof ctx?.get === 'function' ? ctx.get('profileContext') : ctx?.profileContext)?.dir
    || process.env.DSH_PROFILE_DIR
    || (process.env.DSH_PROFILE ? path.join(os.homedir(), '.dsh', 'profiles', process.env.DSH_PROFILE) : null)
  const base = profileDir || process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(base, 'qingnang-medical-creator')
}

function mountLegacyStore(load, kind) {
  try { return load() }
  catch (error) {
    if (error?.code !== 'LEGACY_STATE_UNAVAILABLE') throw error
    console.warn(`[qingnang] ${error.message}`)
    // Keep optional legacy routes explicit about failure. Do not let an old
    // store prevent mounting Creator, expose fake empty history, or sync presets.
    return new Proxy({ unavailable: true, dispose: async () => {} }, {
      get(target, key) {
        if (Object.hasOwn(target, key)) return target[key]
        throw legacyStateUnavailable(kind)
      },
    })
  }
}

export async function apply(ctx, config = {}) {
  if (config.creatorOnly) return mountCreatorTools(ctx, config.serviceKey)
  if (config.standardOnly) return mountStandardTools(ctx, config.serviceKey)
  if (config.silenceHostContext) {
    // Silence host dev/surface context in isolated medical presets without modifying Host plugins.
    const offs = []
    const sp = typeof ctx?.get === 'function' ? ctx.get('systemPrompt') : ctx?.systemPrompt
    if (sp) {
      const orderOf = (fn, key, fallback) => { try { return typeof sp[fn] === 'function' ? sp[fn](key) : fallback } catch { return fallback } }
      for (const [name, secKey, ctxKey, secFb, ctxFb] of [
        ['harness:source', 'HARNESS_SOURCE', 'HARNESS_SOURCE', 10000, 200],
        ['app:web-surface', 'WEB_SURFACE', 'WEB_SURFACE', 10100, 210],
      ]) {
        if (typeof sp.section === 'function') offs.push(sp.section({ name, order: orderOf('getSectionOrder', secKey, secFb), interpolate: false, text: '' }))
        if (typeof sp.context === 'function') offs.push(sp.context({ name, order: orderOf('getContextOrder', ctxKey, ctxFb), interpolate: false, text: '' }))
      }
    }
    return () => { for (const off of offs.reverse()) { try { off?.() } catch { /* noop */ } } }
  }
  if (config && config.personaOnly) {
    // persona-scope mount (agent preset): only guidance text, no global registrations
    const off = ctx.systemPrompt.section({
      name: 'qingnang-creator:persona',
      order: 120,
      text: String(config.persona ?? ''),
    })
    return () => { try { off() } catch { /* noop */ } }
  }

  const {ignoredCatalogDir, ...runtime} = resolveRuntimeDirs(config, PKG_DIR)
  const cfg = {
    ...runtime,
    ecosystemTimeoutMs: config.ecosystemTimeoutMs,
    ecosystemInstallTimeoutMs: config.ecosystemInstallTimeoutMs,
    ecosystemDshEntry: config.ecosystemDshEntry,
    dataDir: config.dataDir || defaultDataDir(),
  }
  if (ignoredCatalogDir) {
    console.warn(`[qingnang] configured catalogDir "${ignoredCatalogDir}" holds a CLI too old for this plugin; using the bundled CLI instead. Remove catalogDir/ecosystemDir from the plugin config to stop this warning.`)
  }
  if (!cfg.catalogDir || !fs.existsSync(cfg.catalogDir)) {
    console.warn(`[qingnang] ${CLI_SETUP_MESSAGE}`)
  }

  const catalog = new Catalog(cfg.dataDir)
  const dir = storeDir(ctx)
  const market = createMarketLoader(catalog, cfg, path.join(dir, 'user-inventory'))
  fs.mkdirSync(dir, { recursive: true })
  const profiles = mountLegacyStore(() => new ProfileStore(dir, SELF_NAME), 'profile')
  const rsi = mountLegacyStore(() => new Rsi(dir), 'RSI')
  const creator = await mountCreatorHost(ctx, cfg, SELF_NAME, dir, {market})

  // Discovery belongs to the Creator preset's med_cli. The UI catalog does
  // not contribute global Agent tools or guidance to generated task presets.
  let server = { disposer: null, setPromptRefresh: () => {} }
  try {
    server = registerServer(ctx, cfg, catalog, profiles, rsi, { creator: creator.service, getMarket: market })
  } catch (err) {
    // duplicate route from a previous live instance: that instance keeps serving
    console.warn(`[qingnang] web route not re-registered (older live instance may serve it): ${err?.message ?? err}`)
  }

  if (!profiles.unavailable) {
    await profiles.syncPresets(ctx.agentPresets)
    if (profiles.lastSyncError) {
      console.warn(`[qingnang] preset sync issue: ${profiles.lastSyncError}`)
    }
  }

  console.log(`[qingnang] ready — ${catalog.entries.length} entries, dataDir=${cfg.dataDir}, store=${dir}`)

  return async () => {
    try { server.disposer?.() } catch { /* noop */ }
    try { await profiles.dispose() } catch { /* noop */ }
    await creator.dispose()
  }}
