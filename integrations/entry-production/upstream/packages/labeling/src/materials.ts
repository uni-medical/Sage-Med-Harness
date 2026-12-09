// LOCKED: false
import assert from 'node:assert/strict';
import { hash, stableJson, record, boundedText, entrySubject, TASKS, CAPABILITIES, STAGES,
  type MaterialReference, type Subject, type RecordValue, type FileReference } from '../../medical-entry-common/src/index.js';

export interface LabelMaterial {
  id: string; role: MaterialReference['role']; origin: 'inventory' | 'file' | 'web'; path?: string;
  sha256: string; entryIds: string[]; revision: string; content: string;
  kind?: unknown; location?: RecordValue; supports?: unknown;
  url?: string; fetchedAt?: string; body?: string; bodySha256?: string; revisionVerified?: boolean;
}

/** 数据：原Entry及可选本地文件清单；算法：默认保留原Git约束，本地模式单独绑定实际文件摘要，不改写source.revision。 */
export function labelSubject(entry: RecordValue, artifactFiles?: FileReference[]): Subject {
  if (artifactFiles === undefined) return entrySubject(entry);
  assert(artifactFiles.length > 0 && new Set(artifactFiles.map(file => file.path)).size === artifactFiles.length, 'Local artifact requires unique files');
  for (const file of artifactFiles) assert(file.path && /^[a-f0-9]{64}$/.test(file.sha256), 'Invalid local artifact binding');
  assert(typeof entry.stable_id === 'string' && entry.stable_id.startsWith('entry:'), 'Invalid local Entry ID');
  return { entryId: entry.stable_id, entryDigest: hash(stableJson(entry)), revision: hash(stableJson([...artifactFiles].sort((a, b) => a.path.localeCompare(b.path)))) };
}

/** 数据：原Entry；算法：只投影设计约定的现有字段，未知说明与schema保持null。 */
export function entryView(entry: RecordValue, boundSubject?: Subject): RecordValue {
  const subject = boundSubject ?? entrySubject(entry), source = record(entry.source, 'Entry source');
  boundedText(source.repository, 'source.repository'); boundedText(entry.name, 'Entry name');
  const schema = record(entry.interface ?? {}, 'interface');
  const side = (name: string) => ({ schema: record(schema[name] ?? {}, 'interface.' + name).schema ?? null });
  return { stable_id: subject.entryId, type: entry.type, name: entry.name, description: entry.description ?? null, url: entry.url ?? null,
    source: { repository: source.repository, revision: source.revision ?? null, url: source.url ?? null }, locator: entry.locator ?? null,
    interface: { input: side('input'), output: side('output') } };
}

/** 数据：平台词表；算法：完整提供35项ID、名称和定义，按三个维度分组。 */
export function labelLexicon(): RecordValue {
  const project = (values: typeof TASKS) => values.map(({ id, name, definition }) => ({ id, name, definition }));
  return { task: project(TASKS), cap: project(CAPABILITIES), stage: project(STAGES) };
}

/** 数据：源码文本；算法：跟踪引号和注释，保留完整对象/函数块的原始字节区间，不执行代码。 */
function braceBlocks(content: string): { start: number; end: number }[] {
  const stack: number[] = [], blocks: { start: number; end: number }[] = [];
  let quote = '', lineComment = false, blockComment = false;
  for (let i = 0; i < content.length; i++) {
    const c = content[i]!, next = content[i + 1];
    if (lineComment) { if (c === '\n') lineComment = false; continue; }
    if (blockComment) { if (c === '*' && next === '/') { blockComment = false; i++; } continue; }
    if (quote) { if (c === '\\') i++; else if (c === quote) quote = ''; continue; }
    if (c === '/' && next === '/') { lineComment = true; i++; continue; }
    if (c === '/' && next === '*') { blockComment = true; i++; continue; }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
    if (c === '{') stack.push(i);
    else if (c === '}' && stack.length) blocks.push({ start: stack.pop()!, end: i + 1 });
  }
  return blocks;
}

/** 数据：原材料和Tool身份；算法：共享注册文件只取当前Tool的完整对象/函数块，无法确认则不给功能依据。 */
export function scopeMaterial(content: string, entry: RecordValue): string {
  const name = String(entry.name), escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const registrations = [...content.matchAll(/["']?(?:name|tool_name)["']?\s*[:=]\s*["']([^"']+)["']/g)];
  const own = registrations.filter(match => match[1] === name);
  const blocks = braceBlocks(content);
  for (const marker of own) {
    const block = blocks.filter(block => block.start < marker.index! && block.end > marker.index! + marker[0].length)
      .sort((a, b) => a.end - a.start - (b.end - b.start))[0];
    if (block) {
      const text = content.slice(block.start, block.end);
      const others = [...text.matchAll(/["']?(?:name|tool_name)["']?\s*[:=]\s*["']([^"']+)["']/g)];
      if (others.every(match => match[1] === name)) return text;
    }
  }
  for (const section of content.matchAll(/^\s*\[\[(?:bin|tool)\]\][\s\S]*?(?=^\s*\[|$(?![\s\S]))/gm)) {
    if (new RegExp('^\\s*name\\s*=\\s*["\']' + escaped + '["\']', 'm').test(section[0])) return section[0];
  }
  const functionMarker = new RegExp('(?:async\\s+)?(?:def|fn|function)\\s+' + escaped + '\\s*\\(').exec(content);
  if (functionMarker) {
    const start = content.lastIndexOf('\n', functionMarker.index) + 1;
    const body = blocks.filter(block => block.start >= functionMarker.index).sort((a, b) => a.start - b.start)[0];
    if (!/\bdef\s/.test(functionMarker[0]) && body) return content.slice(start, body.end);
    const line = content.slice(start, functionMarker.index), indent = line.match(/^\s*/)?.[0].length ?? 0;
    let end = content.length;
    const rest = content.slice(functionMarker.index + functionMarker[0].length);
    for (const match of rest.matchAll(/\n([ \t]*)(?:async\s+)?(?:def|class|@)\b/g)) {
      if (match[1]!.length <= indent) { end = functionMarker.index + functionMarker[0].length + match.index!; break; }
    }
    return content.slice(start, end);
  }
  if (entry.type === 'mcp-tool' && registrations.length) return '';
  const heading = new RegExp('^(#{1,6})[^\\n]*\\b' + escaped + '\\b[^\\n]*$', 'im').exec(content);
  if (heading) {
    const start = heading.index, rest = content.slice(start + heading[0].length);
    const next = new RegExp('^#{1,' + heading[1]!.length + '}\\s', 'm').exec(rest);
    return content.slice(start, next ? start + heading[0].length + next.index : content.length);
  }
  if (entry.type === 'mcp-tool') return '';
  return new RegExp('(?:^|[^A-Za-z0-9_])' + escaped + '(?:$|[^A-Za-z0-9_])', 'i').test(content) ? content : '';
}

/** 数据：原Entry五字段证据；算法：核对仓库和revision后裁出当前Tool内容，保留原字段名和语义。 */
export function inventoryMaterials(entry: RecordValue, boundSubject?: Subject): LabelMaterial[] {
  const subject = boundSubject ?? entrySubject(entry), view = entryView(entry, subject), source = record(entry.source, 'source');
  const descriptions: string[] = [];
  // 数据：原描述和schema说明；算法：同时保留未经过JSON转义的原文，含引号的功能说明仍可逐字引用。
  const collect = (value: unknown): void => {
    if (!value || typeof value !== 'object') return;
    for (const [key, item] of Object.entries(value)) {
      if (key === 'description' && typeof item === 'string') descriptions.push(item);
      else if (item && typeof item === 'object') collect(item);
    }
  };
  collect(view);
  const inventoryContent = descriptions.join('\n') + '\n' + stableJson(view);
  const result: LabelMaterial[] = [{ id: 'inventory', role: 'entry', origin: 'inventory', sha256: hash(inventoryContent),
    entryIds: [subject.entryId], revision: subject.revision, content: inventoryContent }];
  for (const raw of Array.isArray(entry.evidence) ? entry.evidence : []) {
    const evidence = record(raw, 'evidence'), location = record(evidence.location ?? {}, 'evidence.location');
    if (location.repository !== source.repository || location.revision !== source.revision || typeof evidence.content !== 'string') continue;
    const content = scopeMaterial(evidence.content, entry); if (!content.trim()) continue;
    const id = boundedText(evidence.id, 'evidence.id', 128);
    assert(!result.some(material => material.id === id), 'Duplicate evidence material ID');
    const path = String(location.path ?? '');
    result.push({ id, kind: evidence.kind ?? null, location, supports: evidence.supports ?? null, content,
      role: /\.(?:json|ya?ml)$/i.test(path) ? 'schema' : /\.(?:md|rst|txt)$/i.test(path) ? 'documentation' : 'implementation',
      origin: 'inventory', sha256: hash(content), entryIds: [subject.entryId], revision: subject.revision });
  }
  return result;
}

/** 数据：已核对材料；算法：原evidence保留五字段，其他材料沿用加载器格式；原Entry说明由entry占位符提供。 */
export function materialViews(materials: LabelMaterial[]): RecordValue[] {
  return materials.filter(material => material.id !== 'inventory').map(material => material.kind !== undefined
    ? { id: material.id, kind: material.kind, location: material.location, supports: material.supports, content: material.content }
    : { id: material.id, role: material.role, revision: material.revision, content: material.content,
      ...(material.url ? { url: material.url } : {}) });
}

/** 数据：正文URL和原Entry固定来源；算法：只认同仓库、完整revision的GitHub/blob或raw URL，未知版本仅作线索。 */
export function pinnedSourceUrl(url: string, entry: RecordValue): boolean {
  const source = record(entry.source, 'source');
  if (typeof source.revision !== 'string' || !/^[a-f0-9]{40,64}$/.test(source.revision)) return false;
  const repository = String(source.repository).replace(/^https:\/\/github.com\//i, '').replace(/\.git$|\/$/g, '').toLowerCase();
  try {
    const parsed = new URL(url), parts = decodeURIComponent(parsed.pathname).split('/').filter(Boolean);
    if (parsed.username || parsed.password || parsed.port || !['http:', 'https:'].includes(parsed.protocol)) return false;
    const pathRepo = parts.slice(0, 2).join('/').toLowerCase();
    return pathRepo === repository && (parsed.hostname === 'github.com' && ['blob', 'raw'].includes(parts[2] ?? '') && parts[3] === source.revision
      || parsed.hostname === 'raw.githubusercontent.com' && parts[2] === source.revision);
  } catch { return false; }
}

/** 数据：已获取网页正文；算法：保存全文与摘要，只有固定版本且定位到本Tool的片段可引用。 */
export function webMaterial(url: string, body: string, entry: RecordValue, boundSubject?: Subject): LabelMaterial {
  const subject: Subject = boundSubject ?? entrySubject(entry), verified = pinnedSourceUrl(url, entry), content = verified ? scopeMaterial(body, entry) : '';
  return { id: 'web-' + hash(url + '\n' + body).slice(0, 32), role: content ? 'implementation' : 'provider', origin: 'web',
    url, fetchedAt: new Date().toISOString(), body, bodySha256: hash(body), revisionVerified: verified,
    content, sha256: hash(content), entryIds: [subject.entryId], revision: subject.revision };
}
