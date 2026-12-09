// LOCKED: false
import assert from 'node:assert/strict';
import { createEntryApiServer } from './http.js';
import { createEntryService } from './deployment.js';

/** 数据：服务配置与现有工具链；算法：部署侧配置读取范围/政策/可信运行器，调用方只提供input或stable_id。 */
async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes('--help')) { process.stdout.write('用法：npm run serve -- --config examples/entry-service.json\n环境：DEEPSEEK_API_KEY，非本机监听时还需ENTRY_API_TOKEN\n'); return; }
  assert(args.length === 2 && args[0] === '--config', 'expected --config <file>');
  const { service, host, port, token, logger, pool, maxBodyBytes } = await createEntryService(args[1]!);
  const server = createEntryApiServer(service, { ...(token ? { bearerToken: token } : {}), ...(maxBodyBytes ? { maxBodyBytes } : {}) });
  process.once('SIGINT', () => { server.closeAllConnections(); server.close(); }); process.once('SIGTERM', () => { server.closeAllConnections(); server.close(); });
  await new Promise<void>((done, reject) => { server.once('error', reject); server.listen(port, host, done); });
  logger.record('entry_service_listening', { address: server.address(), poolRoot: pool.root });
  process.stdout.write(JSON.stringify({ address: server.address(), poolRoot: pool.root }) + '\n');
}
main().catch(error => { process.stderr.write('[entry-service] ' + String(error instanceof Error ? error.message : error).replace(/sk-[A-Za-z0-9_-]+/g, '[redacted]') + '\n'); process.exitCode = 1; });
