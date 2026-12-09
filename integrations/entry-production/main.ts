// LOCKED: false
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {createEntryService} from './upstream/packages/entry-intake/producers/src/service/deployment.js'
import {createEntryApiServer} from './upstream/packages/entry-intake/producers/src/service/http.js'
import {generateSkill, refineEntrySearch, type PaperConversion} from './intake.js'
import {loadApiProfile, requestConfiguredApi} from '../../src/cli/api-config-cli.js'
import {planHarness} from './harness.js'
/** 数据：现有生产部署；算法：共用模型与产物目录增加统一研究入口，最终登记仍由 CLI 的用户确认控制。 */
async function main(): Promise<void> {
  const args = process.argv.slice(2); assert(args.length === 2 && args[0] === '--config', 'expected --config FILE')
  const deployed = await createEntryService(args[1]!)
  const server = createEntryApiServer(deployed.service, {...(deployed.token ? {bearerToken: deployed.token} : {}), research: async (input, signal) => {
    if (input && typeof input === 'object' && !Array.isArray(input) && (input as Record<string, unknown>).operation === 'metaharness') {
      return planHarness(input, {model: deployed.service.options.model, directory: join(deployed.pool.root, 'research')}, signal)
    }
    if (input && typeof input === 'object' && (input as Record<string, unknown>).operation === 'entry-search') return refineEntrySearch(input, {model:deployed.service.options.model,directory:join(deployed.pool.root,'research')},signal)
    let configured = false
    try {await loadApiProfile('paper2agent'); configured = true} catch (error) {if (!(error instanceof Error && error.message.startsWith('API 未配置'))) throw error}
    return generateSkill(input, {model: deployed.service.options.model, directory: join(deployed.pool.root, 'research'), ...(configured ? {paper2agent: async (request: Record<string, unknown>, conversionSignal: AbortSignal) => {
      const result = await requestConfiguredApi('paper2agent', {path: '/convert', method: 'POST', input: request, signal: conversionSignal}) as PaperConversion
      assert(result && Array.isArray(result.materials) && Array.isArray(result.tools) && result.receipt?.generator === 'paper2agent', 'conversion host must return actual Paper2Agent artifacts and receipt')
      return result
    }} : {})}, signal)
  }})
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => {server.closeAllConnections(); server.close()})
  await new Promise<void>((done, reject) => {server.once('error', reject); server.listen(deployed.port, deployed.host, done)})
  deployed.logger.record('entry_service_listening', {address: server.address(), research: true})
  process.stdout.write(JSON.stringify({address: server.address(), research: true}) + '\n')
}
main().catch(error => {process.stderr.write('[entry-service] ' + String(error instanceof Error ? error.message : error).replace(/sk-[A-Za-z0-9_-]+/g, '[redacted]') + '\n'); process.exitCode = 1})
