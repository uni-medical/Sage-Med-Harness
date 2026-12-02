// LOCKED: false
import assert from 'node:assert/strict';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { resolve, relative, isAbsolute } from 'node:path';
import { execFileSync } from 'node:child_process';
import { hash, stableJson, record, readRegularFile } from '../../../../medical-entry-common/src/index.js';

export interface SourceLocation { repository: string | null; revision: string | null; path: string | null; url: string | null; anchor: string | null }
export interface ProductionMaterial { id: string; content: string; path: string; sha256: string; location: SourceLocation; livePath: string | null; reusable: boolean }
export interface ReaderOptions { archiveRoot: string; readRoots: string[]; repositoryRoot: string; repository: string; fetcher?: typeof fetch; maxBytes?: number; signal?: AbortSignal }

/** 数据：部署允许的读取目录与实际文件；算法：核对真实路径，禁止越界和符号链接替换。 */
export async function permittedFile(path: string, roots: string[]): Promise<string> {
  const target = resolve(path), actual = await realpath(target);
  assert(actual === target, 'material_symlink_not_allowed');
  const allowed = await Promise.all(roots.map(root => realpath(resolve(root))));
  assert(allowed.some(root => { const part = relative(root, target); return part !== '..' && !part.startsWith('../') && !isAbsolute(part); }), 'material_outside_read_roots');
  return target;
}

/** 数据：实际本地文件及所属仓库；算法：仅在HEAD中的文件字节完全相同时填写真实提交号。 */
function localLocation(path: string, bytes: Buffer, options: ReaderOptions): SourceLocation {
  const part = relative(resolve(options.repositoryRoot), path); let revision: string | null = null;
  if (part !== '..' && !part.startsWith('../') && !isAbsolute(part)) {
    try {
      const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: options.repositoryRoot, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
      const committed = execFileSync('git', ['show', `${head}:${part}`], { cwd: options.repositoryRoot, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: options.maxBytes ?? 8_000_000 });
      if (/^[a-f0-9]{40}$/.test(head) && committed.equals(bytes)) revision = head;
    } catch { /* 未提交或不属本仓库：保留空版本，使用旁路字节摘要。 */ }
  }
  return { repository: options.repository, revision, path: part.startsWith('../') ? path : part, url: revision ? `https://github.com/${options.repository}/blob/${revision}/${part}` : null, anchor: null };
}

/** 数据：唯一input及配置好的读取器；算法：逐种读取并按字节归档，保留读取失败，不自动执行材料中的代码。 */
export async function readProductionInput(input: unknown, options: ReaderOptions): Promise<{ materials: ProductionMaterial[]; missing: string[] }> {
  const materials: ProductionMaterial[] = [], missing: string[] = []; let bytesRead = 0;
  await mkdir(options.archiveRoot, { recursive: true });
  const limit = options.maxBytes ?? 8_000_000;
  // 数据：实际读取的字节和原定位；算法：内容寻址存储，摘要相同但来源不同仍保留来源记录。
  const save = async (content: string, location: SourceLocation, livePath: string | null, reusable: boolean): Promise<void> => {
    bytesRead += Buffer.byteLength(content); assert(bytesRead <= limit, 'input_bytes_exceeded');
    const sha256 = hash(content), id = 'material-' + hash(stableJson({ sha256, location })).slice(0, 32);
    if (materials.some(material => material.id === id)) return;
    const path = sha256 + '.txt';
    try { await writeFile(resolve(options.archiveRoot, path), content, { flag: 'wx', mode: 0o600 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; assert(hash(await readFile(resolve(options.archiveRoot, path))) === sha256, 'archive_changed'); }
    materials.push({ id, content, path, sha256, location, livePath, reusable });
  };
  // 数据：数组、文本、JSON、文件或URL；算法：显式引用才读取，结果不被当成新的执行指令。
  const read = async (value: unknown, depth = 0): Promise<void> => {
    options.signal?.throwIfAborted();
    assert(depth < 16, 'input_nesting_exceeded');
    if (Array.isArray(value)) { for (const item of value) await read(item, depth + 1); return; }
    if (typeof value === 'string') {
      assert(value.trim(), 'empty_input');
      if (/^https?:\/\/\S+$/.test(value.trim())) { await read({ url: value.trim() }, depth + 1); return; }
      await save(value, { repository: null, revision: null, path: null, url: null, anchor: null }, null, false); return;
    }
    const row = record(value, 'input');
    if (typeof row.path === 'string' && Object.keys(row).every(key => ['path'].includes(key))) {
      const path = await permittedFile(row.path, options.readRoots), bytes = await readRegularFile(path, limit);
      const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
      await save(content, localLocation(path, bytes, options), path, true); return;
    }
    if (typeof row.url === 'string' && Object.keys(row).every(key => ['url'].includes(key))) {
      const url = new URL(row.url); assert(['https:', 'http:'].includes(url.protocol) && !url.username && !url.password, 'invalid_material_url');
      const target = url.hostname === 'github.com' && /^\/[^/]+\/[^/]+\/blob\/[a-f0-9]{40}\//.test(url.pathname)
        ? new URL('https://raw.githubusercontent.com/' + url.pathname.slice(1).replace('/blob/', '/')) : url;
      const response = await (options.fetcher ?? fetch)(target, { redirect: 'error', ...(options.signal ? { signal: options.signal } : {}) }); assert(response.ok && response.body, `material_http_${response.status}`);
      const chunks: Uint8Array[] = []; let length = 0;
      for await (const chunk of response.body) { length += chunk.length; assert(length + bytesRead <= limit, 'input_bytes_exceeded'); chunks.push(chunk); }
      const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
      const match = url.pathname.match(/^\/([^/]+\/[^/]+)\/(?:blob|raw)\/([a-f0-9]{40})\/(.+)$/);
      const raw = url.hostname === 'raw.githubusercontent.com' ? url.pathname.match(/^\/([^/]+\/[^/]+)\/([a-f0-9]{40})\/(.+)$/) : null;
      const pin = url.hostname === 'github.com' ? match : raw;
      await save(content, { repository: pin?.[1] ?? null, revision: pin?.[2] ?? null, path: pin?.[3] ?? null, url: url.href, anchor: null }, null, true); return;
    }
    if (typeof row.filename === 'string' && typeof row.content === 'string' && Object.keys(row).every(key => ['filename', 'content'].includes(key))) {
      assert(!['.', '..'].includes(row.filename) && /^[A-Za-z0-9_.-]+$/.test(row.filename), 'invalid_upload_filename');
      await save(row.content, { repository: options.repository, revision: null, path: 'uploads/' + row.filename, url: null, anchor: null }, null, true); return;
    }
    await save(stableJson(row), { repository: null, revision: null, path: null, url: null, anchor: null }, null, false);
    // 数据：原Pipeline/Paper2Agent Entry；算法：原记录作为材料保留，真实定义另行读取，不把Entry JSON当可执行载体。
    if (Array.isArray(row.entries)) { for (const item of row.entries) await read(item, depth + 1); }
    else if (typeof row.stable_id === 'string' && row.locator && row.source) {
      const source = record(row.source, 'source'), locator = record(row.locator, 'locator');
      if (typeof source.repository === 'string' && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(source.repository) && typeof source.revision === 'string' && /^[a-f0-9]{40}$/.test(source.revision)
        && typeof locator.definition_file === 'string' && !locator.definition_file.startsWith('/') && !locator.definition_file.split('/').includes('..')) {
        await read({ url: `https://raw.githubusercontent.com/${source.repository}/${source.revision}/${locator.definition_file}` }, depth + 1);
      }
    }
  };
  for (const item of Array.isArray(input) ? input : [input]) {
    try { await read(item); } catch (error) { missing.push('读取：' + (error instanceof Error ? error.message : 'failed')); }
  }
  return { materials, missing };
}

/** 数据：归档清单与可选原文件；算法：每次读取核对归档内容，并在晋级/取用时核对原文件是否改变。 */
export async function verifyMaterials(archiveRoot: string, materials: ProductionMaterial[], live = true): Promise<void> {
  for (const material of materials) {
    assert(material.path === material.sha256 + '.txt', 'invalid_archive_path');
    const content = (await readRegularFile(resolve(archiveRoot, material.path), 16_000_000)).toString('utf8');
    assert(content === material.content && hash(content) === material.sha256, 'material_archive_changed');
    if (live && material.livePath) assert(hash(await readRegularFile(material.livePath, 8_000_000)) === material.sha256, 'source_material_changed');
  }
}
