/** Web API for the Qingnang panel: handler route /api/qingnang-creator on the DSH
 * web server (same-origin for the Web GUI). Handler routes own the full
 * response lifecycle, so both GET and POST (mutations) work — resource routes
 * answer GET/HEAD only. All data is real — CLI passthrough or bundled
 * evidence. */
import { createMarketLoader } from './market.js'
import { runCli } from './cli.js'
import { readFile } from 'node:fs/promises'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { taskError, validateTaskQuery, validateTaskLimit, validateTaskId } from './task-retrieval.js'
import { createHostedTaskRetrieval } from './task-query-host.js'
import { displayComponentStatus } from './creator/component-status.js'
import {inspectCliReadiness} from './cli-readiness.js'
import { dataFileExists } from './data-file.js'
import { matchesMarketPlan } from './creator/component-preflight.js'

const LEGACY_MUTATIONS = new Set(['/profiles/create', '/profiles/save', '/profiles/rollback', '/profiles/copy', '/profiles/import', '/rsi/run', '/rsi/adopt', '/rsi/reject'])
const PLUGIN_PKG = (() => {
  try { return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) }
  catch { return { name: 'sagemed-harness', version: '0.0.0' } }
})()
const RELEASES_URL = 'https://github.com/uni-medical/Sage-Med-Harness/releases'
function compareSemver(a, b) {
  const parse = v => String(v ?? '').replace(/^v/i, '').split('-')[0].split('.').map(n => Number.parseInt(n, 10) || 0)
  const pa = parse(a), pb = parse(b)
  for (let i = 0; i < 3; i++) { if (pa[i] !== pb[i]) return pa[i] - pb[i] }
  return 0
}
async function checkPluginUpdate() {
  const current = String(PLUGIN_PKG.version || '0.0.0')
  const sources = [
    {
      url: `https://registry.npmjs.org/${encodeURIComponent(PLUGIN_PKG.name || 'sagemed-harness')}/latest`,
      headers: { accept: 'application/json' },
      parse: data => ({ latest: String(data?.version || '').trim(), releaseUrl: RELEASES_URL }),
    },
    {
      url: 'https://api.github.com/repos/uni-medical/Sage-Med-Harness/releases?per_page=10',
      headers: { accept: 'application/vnd.github+json', 'user-agent': `sagemed-harness/${current}` },
      parse: data => {
        const list = Array.isArray(data) ? data : []
        const assetVersion = r => {
          if (!Array.isArray(r?.assets)) return ''
          for (const a of r.assets) {
            const m = String(a?.name || '').match(/^sagemed-harness-(\d+\.\d+\.\d+)\.tgz$/i)
            if (m) return m[1]
          }
          return ''
        }
        const isPluginRelease = r => {
          if (!r || r.draft || r.prerelease) return false
          const tag = String(r.tag_name || '').trim()
          const name = String(r.name || '')
          if (assetVersion(r) || /^sagemed-harness[@-]v?\d+\.\d+\.\d+$/.test(tag)) return true
          return /^v?\d+\.\d+\.\d+$/.test(tag) && !/\bsagemed-cli\b/i.test(name)
        }
        const hit = list.find(isPluginRelease)
        const tag = String(hit?.tag_name || '').trim()
        const latest = assetVersion(hit) || tag.match(/(\d+\.\d+\.\d+)$/)?.[1] || ''
        return {
          latest,
          releaseUrl: typeof hit?.html_url === 'string' && /^https:\/\//.test(hit.html_url) ? hit.html_url : RELEASES_URL,
        }
      },
    },
  ]
  for (const src of sources) {
    try {
      const res = await fetch(src.url, { headers: src.headers, signal: AbortSignal.timeout(5000) })
      if (!res.ok) continue
      const parsed = src.parse(await res.json())
      if (parsed.latest && /^\d+\.\d+\.\d+/.test(parsed.latest)) {
        return { name: PLUGIN_PKG.name || 'sagemed-harness', current, latest: parsed.latest, updateAvailable: compareSemver(parsed.latest, current) > 0, releaseUrl: parsed.releaseUrl, checkedAt: new Date().toISOString() }
      }
    } catch {}
  }
  return { name: PLUGIN_PKG.name || 'sagemed-harness', current, latest: null, updateAvailable: false, releaseUrl: RELEASES_URL, error: 'unavailable', checkedAt: new Date().toISOString() }
}

// Exact allowlist only: never resolve a request path into the filesystem.
const TASK_ASSETS = new Map([
  ['/native-picker.js', [new URL('../native-picker.js', import.meta.url), 'text/javascript; charset=utf-8']],
  ['/ui-locale.js', [new URL('../ui-locale.js', import.meta.url), 'text/javascript; charset=utf-8']],
  ['/market-ui', [new URL('../market-ui.html', import.meta.url), 'text/html; charset=utf-8']],
  ['/market-ui.js', [new URL('../market-ui.js', import.meta.url), 'text/javascript; charset=utf-8']],
  ['/market-ui.css', [new URL('../market-ui.css', import.meta.url), 'text/css; charset=utf-8']],
  ['/task-ui', [new URL('../task-ui.html', import.meta.url), 'text/html; charset=utf-8']],
  ['/task-ui.js', [new URL('../task-ui.js', import.meta.url), 'text/javascript; charset=utf-8']],
  ['/task-ui.css', [new URL('../task-ui.css', import.meta.url), 'text/css; charset=utf-8']],
])
const TASK_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'"
function taskParams(params, allowed, required) {
  if ([...params.keys()].some(k => !allowed.includes(k)) || allowed.some(k => params.getAll(k).length > 1) || required.some(k => params.getAll(k).length !== 1)) {
    throw taskError(400, `Expected ${required.join(', ')} and only ${allowed.join(', ')}`)
  }
}

const jsonBody = (value, status = 200) => JSON.stringify(value)

function sendJson(res, value, status = 200) {
  const text = jsonBody(value, status)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

const errJson = (res, message, status = 400) => sendJson(res, { error: String(message) }, status)

async function sendSaveResult(res, save) {
  try {
    return sendJson(res, await save())
  } catch (error) {
    const decision = error?.saveDecision
    if (error?.stage !== 'pre-dispatch' || error.operationPerformed !== false ||
        !['rejected','cancelled'].includes(decision)) throw error
    return sendJson(res, {error:'Installation was not approved.',saveDecision:decision}, decision==='rejected' ? 403 : 409)
  }
}

function requireCreatorOrigin(req, csrfToken) {
  // Desktop's scheme fetch can omit Origin. Authenticate that case with an
  // unpredictable process token fetched from the authenticated same-origin GET.
  // An explicitly opaque or cross-origin Origin is still rejected.
  const supplied = req.headers?.['x-qingnang-creator-csrf']
  if (typeof supplied !== 'string' || !/^[a-f0-9]{64}$/.test(supplied) || !timingSafeEqual(Buffer.from(supplied), Buffer.from(csrfToken))) throw taskError(403, 'Refresh the plugin before confirming this action')
  const origin = req.headers?.origin
  const expected = `${req.socket?.encrypted ? 'https' : 'http'}://${req.headers?.host}`
  if (origin !== undefined) {
    let parsed
    try { parsed = new URL(origin) } catch { throw taskError(403, 'Same-origin request required') }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.origin !== origin || parsed.origin !== expected) throw taskError(403, 'Same-origin request required')
  }
  if (req.headers?.['sec-fetch-site'] === 'cross-site') throw taskError(403, 'Same-origin request required')
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers?.['content-type'] || '')) throw taskError(415, 'JSON request required')
}

export function registerServer(ctx, cfg, catalog, profiles, rsi, { taskFactory = createHostedTaskRetrieval, creator, getMarket } = {}) {
  const creatorCsrfToken = randomBytes(32).toString('hex')
  // This prefix route is longer than the host's `/api`, so the web server dispatches
  // it here before the host's own authenticated bridge. Handler routes own their
  // request policy: reuse the host's Host/Origin fence and browser-session check
  // instead of a second authentication scheme. Static page assets stay public.
  // DSH 0.2.2 exposes connection.requestRejection and ignores `route.auth`. DSH 0.2.3+ removed
  // requestRejection and admits each request at the route (`route.auth` below, default required).
  const connection = typeof ctx.get === 'function' ? ctx.get('connection') : ctx.connection
  const handlerAdmission = typeof connection?.requestRejection === 'function'
  const rejected = req => {
    if (!handlerAdmission) return false
    // Host/Origin fence (403) then browser/API session (401), exactly as the host's own /api bridge.
    const rejection = connection.requestRejection(req)
    if (rejection === undefined) return false
    throw taskError(rejection, rejection === 401 ? 'unauthorized' : 'forbidden')
  }
  const scopedCliCfg={...cfg,...(typeof creator?.store?.root==='string'?{inventoryRoot:join(creator.store.root,'user-inventory')}:{})}
  const market = getMarket ?? createMarketLoader(catalog, cfg, scopedCliCfg.inventoryRoot)
  const taskPresentation=async()=>{if(typeof catalog.dataDir!=='string'||!dataFileExists(catalog.dataDir,'display-metadata.json'))return row=>row;const service=await market();return row=>({...row,...service.presentation?.(row)})}
  let taskService
  const tasks = () => taskService ??= taskFactory(cfg, catalog, {
    inventoryRoot: typeof creator?.store?.root === 'string' ? join(creator.store.root, 'user-inventory') : undefined,
  })
  let rsiRunning = false
  const route = {
    kind: 'prefix',
    path: '/api/qingnang-creator',
    // Route admission (DSH 0.2.3+): static page assets are public, every other path needs a live session.
    auth: request => TASK_ASSETS.has(request.url.pathname.replace(/^\/api\/qingnang-creator/, '') || '/') ? 'anonymous' : 'required',
    handler: async (req, res) => {
      try {
        const url = new URL(req.url, 'http://localhost')
        const p = url.pathname.replace(/^\/api\/qingnang-creator/, '') || '/'
        const q = url.searchParams
        // Static page assets (task/market UI and their scripts) stay public like the
        // host's own static assets; every data and mutation route requires a session.
        if (!TASK_ASSETS.has(p)) rejected(req)
        if (p === '/creator' || p.startsWith('/creator/')) {
          if (req.method === 'POST' && ['/creator/save', '/creator/save-version', '/creator/resume-startup', '/creator/conversations', '/creator/conversations/manage', '/creator/workspace', '/creator/workspace/reveal', '/creator/benchmark', '/creator/optimization-preferences', '/creator/answer-history', '/creator/workbench/enable-creator', '/creator/distill-preview', '/creator/distill-save', '/creator/distill-save/cancel', '/creator/components', '/creator/component-configuration', '/creator/authorization', '/creator/agent/rename', '/creator/agent/remove', '/creator/draft/hide'].includes(p)) {
            requireCreatorOrigin(req, creatorCsrfToken)
            taskParams(q, [], [])
            if (!creator) return errJson(res, 'Medical Creator service unavailable', 503)
            const body = await readJsonBody(req, p === '/creator/distill-save' ? 64 * 1024 : 16 * 1024).catch(error => {
              if (p === '/creator/component-configuration') throw taskError(400, 'Invalid component configuration request')
              throw error
            })
            if (!body || typeof body !== 'object' || Array.isArray(body)) throw taskError(400, 'Expected JSON object')
            if(p==='/creator/authorization'){
              try{return sendJson(res,creator.resolveAuthorization(body))}
              catch{return errJson(res,'授权未完成，请回到原任务确认服务与使用范围。',400)}
            }
            if (p === '/creator/component-configuration') {
              if(typeof body.sessionId!=='string'||!body.sessionId||typeof body.requestId!=='string'||!body.requestId)throw taskError(400,'Configuration requires its owning conversation and request identity')
              try { return sendJson(res, await creator.ecosystem.configuration.save(body)) }
              catch (error) {
                if(error?.code==='CONFIGURATION_HOST_CLOSED'){
                  const saved=error.configurationSaved===true?true:null,started=error.preparationMayHaveStarted===true,cleared=saved===true&&error.configurationCleared===true
                  const message=cleared?'组件/API 配置已清除，任务未继续。请重新打开配置卡核对。':saved?started?'组件/API 配置已保存；组件准备可能已开始，请核对准备记录，勿重复操作。':'组件/API 配置已保存，任务未继续。请重新打开配置卡核对。':'配置结果需核对，请勿重复提交。请重新打开组件/API 配置卡。'
                  return sendJson(res,{error:message,code:'CONFIGURATION_HOST_CLOSED',configurationSaved:saved,configurationCleared:cleared,preparationMayHaveStarted:started},409)
                }
                return errJson(res, '配置未完成，请检查必填项或重新打开配置卡。密钥不会回显。', 400)
              }
            }
            if (p === '/creator/components') {
              if (Object.keys(body).some(key => !['action','id'].includes(key)) || !['status','recover','retry','cancel'].includes(body.action)) throw taskError(400, 'Expected component operation action and id')
              return sendJson(res, await creator.ecosystem.jobs.control(body))
            }
            if (p === '/creator/resume-startup') {
              const keys = ['sessionId','experimentId','versionId','operationId']
              if (Object.keys(body).length !== keys.length || !keys.every(key => typeof body[key] === 'string' && /^[a-zA-Z0-9_-]{1,160}$/.test(body[key]))) throw taskError(400,'Expected exact session, experiment, version and operation')
              return sendJson(res, await creator.resumeStartup(body))
            }
            if (p === '/creator/save-version') {
              if (Object.keys(body).some(key=>!['experimentId','versionId','expectedBundleDigest'].includes(key)) || !['experimentId','versionId'].every(key=>typeof body[key]==='string'&&body[key].length>0&&body[key].length<=160) || typeof body.expectedBundleDigest!=='string'||!/^[a-f0-9]{64}$/.test(body.expectedBundleDigest)) throw taskError(400,'Expected exact experiment, version and bundle digest')
              return await sendSaveResult(res,()=>creator.saveLibraryVersion(body))
            }
            if (p === '/creator/save') {
              if (Object.keys(body).some(key => !['requestId', 'decision'].includes(key)) || typeof body.requestId !== 'string' || !body.requestId || !['confirm', 'dismiss'].includes(body.decision)) throw taskError(400, 'Expected requestId and confirm or dismiss decision')
              return await sendSaveResult(res,()=>creator.resolveSave(body.requestId, body.decision))
            }
            if (p === '/creator/agent/rename') {
              if (Object.keys(body).some(key => !['experimentId', 'name'].includes(key)) || typeof body.experimentId !== 'string' || !body.experimentId || body.experimentId.length > 160 || typeof body.name !== 'string' || !body.name.trim() || body.name.trim().length > 200) throw taskError(400, 'Expected experimentId and valid agent name')
              return sendJson(res, await creator.renameAgent({ experimentId: body.experimentId, name: body.name }))
            }
            if (p === '/creator/agent/remove') {
              if (Object.keys(body).some(key => key !== 'experimentId') || typeof body.experimentId !== 'string' || !body.experimentId || body.experimentId.length > 160) throw taskError(400, 'Expected experimentId')
              return sendJson(res, await creator.removeAgent({ experimentId: body.experimentId }))
            }
            if (p === '/creator/draft/hide') {
              if (Object.keys(body).some(key => key !== 'experimentId') || typeof body.experimentId !== 'string' || !body.experimentId || body.experimentId.length > 160) throw taskError(400, 'Expected experimentId')
              return sendJson(res, await creator.hideDraft({ experimentId: body.experimentId }))
            }
            if (p === '/creator/conversations/manage') {
              if (Object.keys(body).some(key => !['action', 'sessionId', 'sessionIds', 'title'].includes(key))) throw taskError(400, 'Unexpected conversation management fields')
              return sendJson(res, creator.manageConversations(body))
            }
            if (p === '/creator/workspace') {
              if (Object.keys(body).some(key => key !== 'path') || (body.path !== null && body.path !== undefined && (typeof body.path !== 'string' || body.path.length > 2048))) throw taskError(400, 'Expected workspace path or null')
              return sendJson(res, creator.setWorkspace({ path: body.path ?? null }))
            }
            if (p === '/creator/benchmark') return sendJson(res, creator.registerBenchmark(body))
            if (p === '/creator/answer-history') {
              if (Object.keys(body).some(k=>!['sessionId','turn'].includes(k)) ||
                  typeof body.sessionId!=='string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(body.sessionId) ||
                  (body.turn!==undefined && (!Number.isSafeInteger(body.turn) || body.turn<1)))
                throw taskError(400,'Expected a conversation id and optional turn number')
              return sendJson(res, creator.answerHistory(body))
            }
            if (p === '/creator/optimization-preferences') {
              if (Object.keys(body).some(key => !['sessionId', 'preferences'].includes(key)) || typeof body.sessionId !== 'string' || !body.sessionId || body.sessionId.length > 160) throw taskError(400, 'Expected sessionId and optimization preferences or null')
              return sendJson(res, creator.setOptimizationPreferences({ sessionId: body.sessionId, preferences: body.preferences ?? null }))
            }
            if (p === '/creator/workbench/enable-creator') {
              if (Object.keys(body).some(key => key !== 'sessionId') || typeof body.sessionId !== 'string' || !body.sessionId || body.sessionId.length > 160) throw taskError(400, 'Expected valid sessionId')
              try { return sendJson(res, creator.latchCreatorForSession(body.sessionId)) }
              catch (error) { return errJson(res, error?.message || 'Unable to enable creator mode', error?.status || 400) }
            }
            if (p === '/creator/distill-preview') {
              if (Object.keys(body).some(key => key !== 'sessionId') || typeof body.sessionId !== 'string' || !body.sessionId || body.sessionId.length > 160) throw taskError(400, 'Expected valid sessionId')
              const ac = new AbortController()
              const onClose = () => { if (!res.writableEnded) ac.abort(new Error('Client disconnected')) }
              res.on('close', onClose)
              try { return sendJson(res, await creator.distillSessionPreview({ sessionId: body.sessionId, signal: ac.signal })) }
              catch (error) { return errJson(res, error?.message || 'Distill preview failed', error?.status || 400) }
              finally { res.off('close', onClose) }
            }
            if (p === '/creator/distill-save') {
              if (Object.keys(body).some(key => !['sessionId', 'name', 'description', 'instructions', 'selectedTools', 'selectedComponents', 'jobId'].includes(key))) throw taskError(400, 'Unexpected fields in distill save request')
              const ac = new AbortController()
              const onClose = () => { if (!res.writableEnded) ac.abort(new Error('Client disconnected')) }
              res.on('close', onClose)
              try { return sendJson(res, await creator.saveDistilledAgent({ ...body, signal: ac.signal })) }
              catch (error) { return errJson(res, error?.message || 'Direct save failed', error?.status || 400) }
              finally { res.off('close', onClose) }
            }
            if (p === '/creator/distill-save/cancel') {
              if (Object.keys(body).some(key => key !== 'jobId') || typeof body.jobId !== 'string' || !body.jobId) throw taskError(400, 'Expected valid jobId')
              try { return sendJson(res, creator.cancelDistillJob(body.jobId)) }
              catch (error) { return errJson(res, error?.message || 'Cancel failed', error?.status || 400) }
            }
            if (p === '/creator/workspace/reveal') {
              if (Object.keys(body).some(key => key !== 'path') || (body.path !== undefined && (typeof body.path !== 'string' || body.path.length > 2048))) throw taskError(400, 'Expected optional workspace path')
              const norm = item => process.platform === 'win32' ? resolve(item).toLowerCase() : resolve(item)
              const allowed = new Set([creator.store.root, creator.activeWorkspaceRoot(), ...creator.recentWorkspaces()].map(norm))
              const target = body.path ? resolve(body.path) : creator.activeWorkspaceRoot()
              if (!allowed.has(norm(target))) throw taskError(403, 'Directory is not an active or recent workspace')
              let isDir = false
              try { isDir = statSync(target).isDirectory() } catch {}
              if (!isDir) throw taskError(400, 'Workspace directory does not exist')
              const cmd = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open'
              const child = spawn(cmd, [target], { detached: true, stdio: 'ignore', windowsHide: false })
              child.on('error', () => {})
              child.unref()
              return sendJson(res, { ok: true, path: target })
            }
            if (Object.keys(body).some(key => !['sessionId', 'presetId', 'name', 'kind', 'key', 'updatedAt', 'cwd', 'title', 'unhide'].includes(key)) || typeof body.sessionId !== 'string' || !body.sessionId || typeof body.presetId !== 'string' || !body.presetId) throw taskError(400, 'Expected conversation index metadata')
            return sendJson(res, await creator.rememberConversation(body))
          }
          if (req.method !== 'GET') return errJson(res, 'Use the native creator conversation for mutations', 405)
          if (!creator) return errJson(res, 'Medical Creator service unavailable', 503)
          if (p === '/creator/version') { taskParams(q, [], []); return sendJson(res, { name: PLUGIN_PKG.name || 'sagemed-harness', version: String(PLUGIN_PKG.version || '0.0.0'), releasesUrl: RELEASES_URL }) }
          if (p === '/creator/check-update') { taskParams(q, [], []); return sendJson(res, await checkPluginUpdate()) }
          if (p === '/creator') {
            taskParams(q, [], [])
            const polling = req.headers?.['x-qingnang-poll'] === '1'
            return sendJson(res, { ...creator.summary({polling}), pluginVersion: String(PLUGIN_PKG.version || '0.0.0'),
              ...await displayComponentStatus(creator.ecosystem, polling), csrfToken: creatorCsrfToken })
          }
          if (p === '/creator/component-configuration') {
            taskParams(q, ['id','sessionId'], ['id','sessionId'])
            try{return sendJson(res,await creator.ecosystem.configuration.describe(q.get('id'),q.get('sessionId')))}
            catch{return errJson(res,'无法读取此会话的组件配置，请回到原任务重新打开配置卡。',400)}
          }
          if (p === '/creator/experiment') { taskParams(q, ['id'], ['id']); return sendJson(res, await creator.inspectLibrary(q.get('id'))) }
          if (p === '/creator/standard-session') {
            taskParams(q, ['sessionId'], ['sessionId'])
            try { return sendJson(res, creator.standardSessionSummary(q.get('sessionId'))) }
            catch (error) { return errJson(res, error?.message || 'Invalid session id', error?.status || 400) }
          }
          if (p === '/creator/distill-save/status') {
            taskParams(q, ['jobId'], ['jobId'])
            try { return sendJson(res, creator.distillJobStatus(q.get('jobId'))) }
            catch (error) { return errJson(res, error?.message || 'Invalid distill job id', error?.status || 400) }
          }
          return errJson(res, 'no such creator route', 404)
        }
        if (req.method === 'POST' && LEGACY_MUTATIONS.has(p)) {
          requireCreatorOrigin(req, creatorCsrfToken)
          taskParams(q, [], [])
        }
        const body = (req.method === 'POST' && !(p.startsWith('/task/') || p === '/task-ui' || p === '/task-ui.js' || p === '/task-ui.css')) ? await readJsonBody(req) : {}

        if (p.startsWith('/task/') || TASK_ASSETS.has(p)) {
          if (req.method !== 'GET') return errJson(res, 'Only GET is supported', 405)
          const asset = TASK_ASSETS.get(p)
          if (asset) {
            if (url.search) return errJson(res, 'no such route', 404)
            let bytes
            try { bytes = await readFile(fileURLToPath(asset[0])) } catch (err) {
              if (err.code === 'ENOENT') return errJson(res, 'task UI asset unavailable', 503)
              throw err
            }
            res.writeHead(200, { 'content-type': asset[1], 'content-length': bytes.length, 'cache-control': 'no-store',
              'content-security-policy': TASK_CSP, 'x-frame-options': 'SAMEORIGIN', 'x-content-type-options': 'nosniff',
              'cross-origin-resource-policy': 'same-origin', 'referrer-policy': 'no-referrer' })
            return res.end(bytes)
          }
          if (p === '/task/catalog') {
            taskParams(q, [], [])
            const data=tasks().catalog();return sendJson(res,{...data,nodes:data.nodes?.map(await taskPresentation())})
          }
          if (p === '/task/plan') {
            taskParams(q, ['q'], ['q'])
            const query = validateTaskQuery(q.get('q'))
            return sendJson(res, await tasks().plan(query))
          }
          if (p === '/task/retrieval') {
            taskParams(q, ['q', 'limit'], ['q'])
            const query = validateTaskQuery(q.get('q')), limit = validateTaskLimit(q.get('limit') ?? '10')
            const data=await tasks().retrieve(query,limit);return sendJson(res,{...data,records:data.records?.map(await taskPresentation())})
          }
          if (p === '/task/neighbors') {
            taskParams(q, ['id'], ['id'])
            const id = validateTaskId(q.get('id'))
            const data=tasks().neighbors(id),present=await taskPresentation();return sendJson(res,{...data,neighbors:data.neighbors.map(item=>({...item,node:present(item.node)}))})
          }
          if (p === '/task/attributes') {
            taskParams(q, ['id'], ['id'])
            const id = validateTaskId(q.get('id'))
            return sendJson(res, tasks().attributes(id))
          }
          return errJson(res, 'no such route', 404)
        }
        if (p.startsWith('/market/')) {
          if(req.method!=='GET')return errJson(res,'Only GET is supported',405)
          try {
            if(p==='/market/facets'){taskParams(q,[],[]);return sendJson(res,(await market()).facets())}
            if(p==='/market/list'){taskParams(q,['q','type','domain','subdomain','theme','sort','page','layer','risk','function','lang'],[]);return sendJson(res,(await market()).list(q))}
            if(p==='/market/entry'){taskParams(q,['id','lang'],['id']);const lang=q.get('lang');if(lang!==null&&!['en','zh'].includes(lang))throw taskError(400,'Invalid language');const d=(await market()).detail(q.get('id'),lang);return d?sendJson(res,d):errJson(res,'entry not found',404)}
            if(p==='/market/preflight'){
              taskParams(q,['id'],['id'])
              const view=await market(), id=validateTaskId(q.get('id')), row=view.detail(id)
              const baseEntry=row&&(catalog.row(row.nativeEntryId??id)??(row.catalogOnly === true && row.nativeEntryId === id ? row : null))
              if(!baseEntry||row.native||row.sourceOnly)return errJson(res,'Component has no local catalog entry',404)
              const entry=row.install?.catalogSpecifier
                ? {...baseEntry, revision: baseEntry.revision ?? row.revision, install: {...baseEntry.install, specifier: row.install.catalogSpecifier}}
                : baseEntry
              const ecosystem=creator?.ecosystem
              if(!ecosystem?.executeCli)return errJson(res,'Current component check unavailable',503)
              const platformRe=/requires (?:glibc .+, )?Linux x86-64|requires Linux x86-64|native-windows-missing-dependency-artifact|no binary for this host platform/i
              try {
                const result=await ecosystem.executeCli({args:['metaharness','install',entry.id,'--dry-run','--json']}, {signal:AbortSignal.timeout(30_000)})
                const plan=result.data?.plan, adapter=result.adapter, userInstallOverride=result.data?.userInstallOverride??null
                if(result.status!=='completed'){
                  if(platformRe.test(String(result.data?.error?.message??result.diagnostic??''))) return sendJson(res,{status:'platform-unsupported',...(userInstallOverride?{userInstallOverride}:{})})
                  return errJson(res,'Current component check unavailable',503)
                }
                if(result.data?.status!=='planned'||plan?.type!==row.type||!adapter)return errJson(res,'Current component check unavailable',503)
                if(!matchesMarketPlan(result.data,entry)&&!(entry!==baseEntry&&matchesMarketPlan(result.data,baseEntry)))return errJson(res,'Current component plan does not match the selected entry',503)
                if(adapter.status==='select-mcp-tool') return sendJson(res,{status:adapter.status,
                  tools:adapter.mcpEntryAlternatives.map(id=>({id,listed:view.detail(id)?.type==='mcp'})),...(userInstallOverride?{userInstallOverride}:{})})
                if(adapter.status==='requires-profile') return sendJson(res,{status:adapter.status,command:adapter.command,
                  ...(adapter.activation===undefined?{}:{activation:adapter.activation}),...(userInstallOverride?{userInstallOverride}:{})})
                if((plan.installability==='unsupported'||adapter.status==='unsupported')&&platformRe.test(String(plan.details?.unsupportedReason??adapter.reason??''))){
                  return sendJson(res,{status:'platform-unsupported',...(userInstallOverride?{userInstallOverride}:{})})
                }
                const status=adapter.status==='requires-configuration'&&adapter.configurable?'check-configuration'
                  :adapter.status==='requires-configuration'||plan.installability==='configure'?'requires-configuration'
                  :plan.installability==='unsupported'||adapter.status==='requires-native-adapter'?'requires-native-adapter'
                  :plan.requiresAllowUnreviewed?'requires-configuration'
                  :adapter.supported===true?'planned':null
                if(!status)return errJson(res,'Current component check unavailable',503)
                return sendJson(res,{status,...(userInstallOverride?{userInstallOverride}:{})})
              }catch{return errJson(res,'Current component check unavailable',503)}
            }
            return errJson(res,'no such route',404)
          }catch(e){return errJson(res,e.message,e.status===400?400:500)}
        }
        if (req.method === 'GET' && p === '/atlas') {
          if (!catalog.atlas) return errJson(res, 'atlas snapshot unavailable', 503)
          return sendJson(res, catalog.atlas)
        }
        if (req.method === 'GET' && p === '/catalog') {
          return sendJson(res, {
            meta: catalog.meta,
            provenance: catalog.provenance ? { generatedAt: catalog.provenance.generatedAt, mergeStats: catalog.provenance.mergeStats, limitations: catalog.provenance.limitations } : null,
            entries: catalog.entries,
            featured: catalog.featured(24),
          })
        }
        if (req.method === 'GET' && p === '/entry') {
          const d = catalog.detail(q.get('id') ?? '')
          if (!d) return errJson(res, 'entry not found', 404)
          return sendJson(res, d)
        }
        if (req.method === 'GET' && p === '/quality') {
          const id = q.get('id') ?? ''
          return sendJson(res, { id, quality: catalog.quality[id] ?? null })
        }
        if (req.method === 'GET' && p === '/neighbors') {
          const res2 = await runCli(scopedCliCfg, ['neighbors', q.get('id') ?? '', '--mode', 'relations'], { timeoutMs: 180000 })
          return sendJson(res, compactRelations(res2))
        }
        if (req.method === 'GET' && p === '/search') {
          const args = ['search', q.get('q') ?? '', '--limit', q.get('limit') ?? '10']
          if (q.get('type')) args.push('--type', q.get('type'))
          const res2 = await runCli(scopedCliCfg, args, { timeoutMs: 60000 })
          return sendJson(res, res2)
        }
        if (req.method === 'GET' && p === '/profiles') {
          return sendJson(res, { profiles: profiles.list().map(x => ({ ...x, detail: profiles.get(x.id.replace(/^qingnang-creator:/, '')) })) })
        }
        if (req.method === 'POST' && p === '/profiles/create') {
          const p2 = profiles.create(body)
          await profiles.syncPresets(ctx.agentPresets)
          return sendJson(res, { ok: true, profile: { id: p2.id, versions: p2.versions }, presetError: profiles.lastSyncError ?? null })
        }
        if (req.method === 'POST' && p === '/profiles/save') {
          const p2 = profiles.saveVersion(body.slug, body)
          await profiles.syncPresets(ctx.agentPresets)
          return sendJson(res, { ok: true, profile: p2, presetError: profiles.lastSyncError ?? null })
        }
        if (req.method === 'POST' && p === '/profiles/rollback') {
          const p2 = profiles.rollback(body.slug, body.v)
          await profiles.syncPresets(ctx.agentPresets)
          return sendJson(res, { ok: true, profile: p2, presetError: profiles.lastSyncError ?? null })
        }
        if (req.method === 'POST' && p === '/profiles/copy') {
          const p2 = profiles.duplicate(body.slug)
          await profiles.syncPresets(ctx.agentPresets)
          return sendJson(res, { ok: true, profile: p2, presetError: profiles.lastSyncError ?? null })
        }
        if (req.method === 'POST' && p === '/profiles/import') {
          const p2 = profiles.import(body.doc)
          await profiles.syncPresets(ctx.agentPresets)
          return sendJson(res, { ok: true, profile: p2, presetError: profiles.lastSyncError ?? null })
        }
        if (req.method === 'GET' && p === '/profiles/export') {
          const slug = (q.get('id') ?? '').replace(/^qingnang-creator:/, '')
          return sendJson(res, profiles.export(slug))
        }
        if (req.method === 'GET' && p === '/rsi') {
          return sendJson(res, rsi.snapshot())
        }
        if (req.method === 'GET' && p === '/rsi/tasks') {
          return sendJson(res, rsiStateSafe(catalog))
        }
        if (req.method === 'POST' && p === '/rsi/run') {
          if (rsiRunning) return errJson(res, 'an RSI evaluation is already running', 409)
          rsiRunning = true
          try {
            const tasks = catalog.evalTasks.tasks ?? []
            const record = await rsi.runCycle(cfg, tasks, { strategyId: body.strategyId })
            return sendJson(res, { ok: true, record })
          } finally {
            rsiRunning = false
            refreshSystemPrompt()
          }
        }
        if (req.method === 'POST' && p === '/rsi/adopt') {
          const r = rsi.adopt(body.id)
          refreshSystemPrompt()
          return sendJson(res, { ok: true, record: r, adopted: rsi.state.adopted })
        }
        if (req.method === 'POST' && p === '/rsi/reject') {
          const r = rsi.reject(body.id, body.reason)
          return sendJson(res, { ok: true, record: r })
        }
        if (req.method === 'GET' && p === '/health') {
          return sendJson(res, { ok: true, catalogEntries: catalog.entries.length, catalogDir: cfg.catalogDir, nativeCli:await inspectCliReadiness(cfg) })
        }
        return errJson(res, 'no such route', 404)
      } catch (err) {
        const taskRequest = /^\/api\/qingnang-creator\/task(?:\/|-ui(?:\.|$))/.test(req.url ?? '')
        if(taskRequest&&err?.code==='DSH_MED_CLI_UNAVAILABLE')return sendJson(res,{error:err.message,code:err.code},503)
        const status = [400, 401, 403, 404, 409, 413, 415, 422, 503, 504].includes(err?.status) ? err.status : 500
        return errJson(res, taskRequest && status === 500 ? 'Task service unavailable' : (err?.message ?? String(err)), status)
      }
    },
  }

  let refreshSystemPrompt = () => {}
  const setPromptRefresh = (fn) => { refreshSystemPrompt = fn }
  const unregister = ctx.webServer.register(route)
  const warmupTimer = setTimeout(() => {
    try { market(); const t = tasks(); t.catalog(); t.warmup?.().catch(() => {}) } catch {}
  }, 1500)
  warmupTimer.unref?.()
  const disposer = () => { clearTimeout(warmupTimer); try { unregister() } finally { taskService?.dispose?.() } }
  return { disposer, setPromptRefresh }
}

function rsiStateSafe(catalog) {
  return { tasks: catalog.evalTasks }
}

function readJsonBody(req, limitBytes = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > limitBytes) { reject(taskError(413, 'body too large')); req.resume(); return }
      chunks.push(c)
    })
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve(text ? JSON.parse(text) : {})
      } catch (err) { reject(taskError(400, 'Invalid JSON body')) }
    })
    req.on('error', reject)
  })
}

export function compactRelations(res) {
  const dg = res.dependencyGuidance ?? {}
  return {
    implementation: res.implementation ? { id: res.implementation.id, name: res.implementation.name, type: res.implementation.type } : null,
    relationTotal: (res.relations ?? []).length,
    relationsTruncated: (res.relations ?? []).length > 40,
    relations: (res.relations ?? []).slice(0, 40).map(r => ({ id: r.id ?? null, from: r.from, to: r.to, type: r.type, condition: r.condition ?? null, evidenceKind: r.evidence?.kind ?? null, evidenceQuote: String(r.evidence?.quote ?? '').slice(0, 300), evidenceSource: r.evidence?.source ?? null, integrityStatus: r.evidenceTrace?.integrityStatus ?? null, semanticSupport: r.evidenceTrace?.semanticSupport ?? 'unverified', runtimeVerification: r.evidenceTrace?.runtimeVerification ?? 'unverified' })),
    proposalTotal: (dg.proposedDependencies ?? []).length,
    proposalsTruncated: (dg.proposedDependencies ?? []).length > 20,
    proposedDependencies: (dg.proposedDependencies ?? []).slice(0, 20).map(d => ({ id: d.id ?? null, targetId: d.targetId ?? null, toolHint: d.toolHint ?? null, relation: d.relation ?? null, dependencyKind: d.dependencyKind ?? null, necessity: d.necessity ?? null, basis: d.basis ?? null, condition: d.condition ?? null, reason: String(d.reason ?? '').slice(0, 300), evidenceCommand: d.evidenceCommand ?? null, invocationVerified: d.invocationVerified ?? false, requirednessEstablished: d.requirednessEstablished ?? false })),
    companions: (dg.companions ?? []).slice(0, 20),
    compositionCandidates: Array.isArray(res.compositionCandidates) ? res.compositionCandidates.slice(0, 20) : [],
    analysisStatus: dg.analysisStatus ?? null,
    runtimeVerified: !!(dg.runtimeVerified || res.interface?.runtimeVerified),
    sourceDocumentCount: dg.sourceDocuments?.length ?? 0,
    interface: res.interface?.contract ? { channel: res.interface.contract.channel, inputs: res.interface.contract.inputs, outputs: res.interface.contract.outputs, gaps: res.interface.contract.gaps } : null,
  }
}
