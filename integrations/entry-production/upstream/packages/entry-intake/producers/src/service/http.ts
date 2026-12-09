// LOCKED: false
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { record, stableJson } from '../../../../medical-entry-common/src/index.js';
import type { EntryProductionService } from './service.js';

/** 数据：部署好的服务与请求体大小配置；算法：只暴露produce/promote及只读可用清单，支持JSON和multipart文件，不接收模型或执行器配置。 */
export function createEntryApiServer(service: EntryProductionService, options: { maxBodyBytes?: number; bearerToken?: string; research?: (input: unknown, signal: AbortSignal) => Promise<unknown> } = {}): Server {
  const maxBodyBytes = options.maxBodyBytes ?? 8_000_000;
  return createServer(async (request, response) => {
    const controller = new AbortController(); response.once('close', () => { if (!response.writableFinished) controller.abort(); });
    // 数据：HTTP状态与JSON结果；算法：同一出口，不返回栈、环境或密钥。
    const send = (status: number, value: unknown): void => { response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); response.end(stableJson(value)); };
    try {
      if (options.bearerToken && request.headers.authorization !== 'Bearer ' + options.bearerToken) { send(401, { error: 'unauthorized' }); return; }
      if (request.method === 'GET' && request.url === '/entries/available') { send(200, { entries: await service.available() }); return; }
      if (request.method !== 'POST' || !['/entries/produce', '/entries/promote', ...(options.research ? ['/entries/research'] : [])].includes(request.url ?? '')) { send(404, { error: 'not_found' }); return; }
      const chunks: Buffer[] = []; let length = 0;
      for await (const chunk of request) { length += chunk.length; assert(length <= maxBodyBytes, 'request_body_too_large'); chunks.push(chunk); }
      const body = Buffer.concat(chunks), contentType = request.headers['content-type'] ?? ''; let value: unknown;
      if (contentType.startsWith('multipart/form-data') && request.url === '/entries/produce') {
        const form = await new Response(body, { headers: { 'content-type': contentType } }).formData(); const input: unknown[] = [];
        for (const [key, item] of form) {
          assert(['input', 'file', 'files'].includes(key), 'unknown_form_field');
          if (typeof item === 'string') { assert(key === 'input', 'file_expected'); try { input.push(JSON.parse(item)); } catch { input.push(item); } }
          else input.push({ filename: item.name, content: new TextDecoder('utf-8', { fatal: true }).decode(await item.arrayBuffer()) });
        }
        value = { input };
      } else { assert(contentType.startsWith('application/json'), 'application_json_required'); value = JSON.parse(body.toString('utf8')); }
      const args = record(value, 'request', request.url !== '/entries/promote' ? ['input'] : ['stable_id']);
      if (request.url === '/entries/research') { assert(Object.hasOwn(args, 'input'), 'input_required'); send(200, await options.research!(args.input, controller.signal)); }
      else if (request.url === '/entries/produce') { assert(Object.hasOwn(args, 'input'), 'input_required'); send(200, await service.produce(args.input, undefined, controller.signal)); }
      else { assert(typeof args.stable_id === 'string', 'stable_id_required'); send(200, await service.promote(args.stable_id, undefined, controller.signal)); }
    } catch (error) {
      const message = (error instanceof Error ? error.message : 'request_failed').replace(/sk-[A-Za-z0-9_-]+/g, '[redacted]');
      service.logger.record('entry_api_error', { path: request.url, message });
      send(message === 'request_body_too_large' ? 413 : message.includes('EEXIST') ? 409 : 400, { error: message });
    }
  });
}
