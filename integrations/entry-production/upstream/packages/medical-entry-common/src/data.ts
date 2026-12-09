// LOCKED: false
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, lstat, realpath, mkdir, writeFile, rename, unlink, link, readdir } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { gunzipSync } from 'node:zlib';

export type RecordValue = Record<string, unknown>;
export interface Subject { entryId: string; revision: string; entryDigest: string }
export interface FileReference { path: string; sha256: string }
export interface MaterialReference extends FileReference {
  id: string; entryIds: string[]; revision: string; role: 'entry' | 'schema' | 'implementation' | 'documentation' | 'qa' | 'business' | 'provider';
}
export interface Material extends MaterialReference { content: string }

/** 数据：外部 JSON；算法：限定对象和允许字段，拒绝不受控的配置扩展。 */
export function record(value: unknown, label: string, allowed?: readonly string[]): RecordValue {
  assert(value !== null && typeof value === 'object' && !Array.isArray(value), `${label}: expected object`);
  const result = value as RecordValue;
  if (allowed) assert(Object.keys(result).every(key => allowed.includes(key)), `${label}: unknown fields`);
  return result;
}
/** 数据：外部字符串；算法：检查非空、控制字符与长度上限。 */
export function boundedText(value: unknown, label: string, limit = 4096): string {
  assert(typeof value === 'string' && value.trim().length > 0 && value.length <= limit && !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value), `${label}: invalid text`);
  return value;
}
/** 数据：外部字符串数组；算法：校验长度、唯一性与每一项。 */
export function stringList(value: unknown, label: string, limit = 100): string[] {
  assert(Array.isArray(value) && value.length <= limit, `${label}: expected bounded array`);
  const result = value.map(item => boundedText(item, label));
  assert(new Set(result).size === result.length, `${label}: duplicate values`);
  return result;
}
/** 数据：JSON 值；算法：沿用 05 的递归键排序、两空格及尾换行，保持 Entry 摘要口径一致。 */
export function stableJson(value: unknown): string {
  const sort = (item: unknown): unknown => Array.isArray(item) ? item.map(sort)
    : item !== null && typeof item === 'object' ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) => [key, sort(child)])) : item;
  const serialized = JSON.stringify(sort(value), null, 2);
  assert(serialized !== undefined, 'Value is not JSON serializable');
  return serialized + '\n';
}
/** 数据：文件字节或规范文本；算法：生成 SHA-256，不将摘要当成可信作者认证。 */
export function hash(value: Uint8Array | string): string { return createHash('sha256').update(value).digest('hex'); }
/** 数据：原 Inventory Entry；算法：只生成旁路身份引用，不修改或替换原 Entry。 */
export function entrySubject(value: unknown): Subject {
  const row = record(value, 'Inventory Entry');
  const source = record(row.source, 'Entry.source');
  const entryId = boundedText(row.stable_id, 'stable_id');
  assert(entryId.startsWith('entry:'), 'Expected original Inventory stable_id');
  const revision = boundedText(source.revision, 'revision', 256);
  assert(/^[a-f0-9]{40}$|^[a-f0-9]{64}$/.test(revision), 'Expected full immutable source revision');
  return { entryId, revision, entryDigest: hash(stableJson(row)) };
}
/** 数据：原Entry安装字段；算法：优先读取现有artifact_*制品摘要，兼容旧别名但拒绝同算法冲突，不增写字段。 */
export function entryArtifactPin(value: unknown): string | null {
  const installation = record(record(value, 'Inventory Entry').installation, 'Entry installation');
  // 数据：同一算法的新旧字段；算法：未知保持空值，已有两种表达时必须一致。
  const choose = (canonical: string, legacy: string, normalize: (pin: string) => string): string | null => {
    const current = installation[canonical], previous = installation[legacy];
    if (current !== null && current !== undefined) boundedText(current, canonical, 1024);
    if (previous !== null && previous !== undefined) boundedText(previous, legacy, 1024);
    if (typeof current === 'string' && typeof previous === 'string') assert(normalize(current) === normalize(previous), 'Conflicting original artifact fields: ' + canonical);
    const pin = current ?? previous; return typeof pin === 'string' ? normalize(pin) : null;
  };
  const sri = choose('artifact_integrity_sha512', 'integrity_sha512', pin => pin);
  const sha256 = choose('artifact_sha256', 'sha256', pin => 'sha256:' + pin.replace(/^sha256:/, ''));
  return sri ?? sha256;
}
/** 数据：两个身份引用；算法：同时比较 Entry、完整 revision 和原文摘要。 */
export function sameSubject(left: Subject, right: Subject): boolean {
  return left.entryId === right.entryId && left.revision === right.revision && left.entryDigest === right.entryDigest;
}
/** 数据：受管根和相对文件路径；算法：逐级拒绝越界、符号链接及非普通文件。 */
export async function ownedFile(root: string, path: string): Promise<string> {
  assert(!isAbsolute(path) && !path.includes('\\') && path.split('/').every(p => p && p !== '.' && p !== '..'), 'Invalid material relative path');
  const base = resolve(root), absolute = resolve(base, path);
  assert(absolute.startsWith(base + sep) && await realpath(base) === base, 'Material root/path escape');
  let current = base;
  for (const part of relative(base, absolute).split(sep)) {
    current = join(current, part);
    assert(!(await lstat(current)).isSymbolicLink(), 'Material path contains symlink');
  }
  assert((await lstat(absolute)).isFile(), 'Material is not a regular file');
  return absolute;
}
/** 数据：固定文件引用；算法：有界读取并校验实际字节；O_NOFOLLOW 防止末级链接替换。 */
export async function readBoundFile(root: string, reference: FileReference, maxBytes = 64 * 1024): Promise<Buffer> {
  assert(/^[a-f0-9]{64}$/.test(reference.sha256), 'Invalid material SHA-256');
  const path = await ownedFile(root, reference.path);
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await handle.stat();
    assert(before.isFile() && before.size <= maxBytes, 'Material exceeds byte budget');
    const bytes = await handle.readFile();
    assert(bytes.length <= maxBytes && hash(bytes) === reference.sha256, 'Material digest changed');
    return bytes;
  } finally { await handle.close(); }
}
/** 数据：部署明确选择的输入文件；算法：有界读取普通文件，第一次读取时生成来源摘要。 */
export async function readRegularFile(path: string, maxBytes = 1_000_000): Promise<Buffer> {
  const absolute = await ownedFile(dirname(resolve(path)), basename(path));
  const handle = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat(); assert(info.isFile() && info.size <= maxBytes, 'Input file exceeds byte budget');
    const bytes = await handle.readFile(); assert(bytes.length <= maxBytes, 'Input file grew during read'); return bytes;
  } finally { await handle.close(); }
}
/** 数据：原 04 Inventory 的 JSON/gzip/分卷逻辑路径；算法：只解析原 entries[]，冻结合并原始字节摘要。 */
export async function readOriginalInventory(path: string): Promise<{ entries: RecordValue[]; digest: string; value: RecordValue }> {
  let bytes: Buffer;
  try { bytes = await readRegularFile(path, 128 * 1024 * 1024); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const parts: Buffer[] = []; let total = 0;
    const prefix = basename(path) + '.part';
    const names = (await readdir(dirname(resolve(path)))).filter(name => name.startsWith(prefix) && /^\d{2}$/.test(name.slice(prefix.length))).sort();
    assert(names.length > 0 && names.length <= 99, 'Inventory is missing or has too many parts');
    for (const [index, name] of names.entries()) {
      assert(name === prefix + String(index + 1).padStart(2, '0'), 'Inventory parts are not contiguous');
      const next = await readRegularFile(join(dirname(resolve(path)), name), 128 * 1024 * 1024);
      total += next.length; assert(total <= 128 * 1024 * 1024, 'Inventory parts exceed budget'); parts.push(next);
    }
    bytes = Buffer.concat(parts);
  }
  const decoded = bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes, { maxOutputLength: 512 * 1024 * 1024 }) : bytes;
  assert(decoded.length <= 512 * 1024 * 1024, 'Inventory exceeds expanded budget');
  const value = record(JSON.parse(decoded.toString('utf8')), 'Original Inventory');
  assert(Array.isArray(value.entries), 'Original Inventory entries[] missing');
  return { entries: value.entries.map(entry => record(entry, 'Inventory Entry')), digest: hash(bytes), value };
}
/** 数据：材料引用、受管根和 Entry 身份；算法：只读取同版本且明确归属当前 Tool 的材料。 */
export async function readMaterial(root: string, reference: MaterialReference, subject: Subject): Promise<Material> {
  boundedText(reference.id, 'material.id', 128);
  assert(reference.entryIds.includes(subject.entryId) && reference.revision === subject.revision, 'Material belongs to another Entry/revision');
  const content = (await readBoundFile(root, reference)).toString('utf8');
  assert(content.trim(), 'Empty material');
  return { ...reference, content };
}
/** 数据：部署指定目录和产物文件名；算法：原子发布旁路报告，拒绝已有路径和符号链接。 */
export async function writeArtifact(root: string, name: string, value: unknown, replace = false): Promise<FileReference> {
  assert(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,159}$/.test(name), 'Invalid artifact filename');
  await mkdir(root, { recursive: true });
  assert(await realpath(resolve(root)) === resolve(root), 'Artifact root contains symlink');
  const path = join(resolve(root), name), pending = join(resolve(root), '.' + randomUUID() + '.pending');
  const bytes = stableJson(value);
  try {
    await writeFile(pending, bytes, { flag: 'wx', mode: 0o600 });
    if (!replace) {
      await link(pending, path);
    } else {
      try { assert(!(await lstat(path)).isSymbolicLink(), 'Artifact target is a symlink'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      await rename(pending, path);
    }
  } finally { await unlink(pending).catch(() => undefined); }
  return { path: name, sha256: hash(bytes) };
}
