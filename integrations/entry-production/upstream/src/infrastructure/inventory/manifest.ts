// LOCKED: false
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, lstat, realpath, access, readdir } from 'node:fs/promises';
import { constants } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { entryArtifactPin } from '../../common/medical-entry.js';
import { dirname, resolve, relative, join, sep, basename, isAbsolute } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { json, object, text, type JsonObject } from '../../common/json.js';
// 数据：05既有固定来源适配器；算法：源码与编译目录分别解析同一构建产物，不复制或改写来源规则。
import { generatedMcpPlanIssue, reviewedGeneratedMcpEntry } from '../../../../../../src/authoring/generated-mcp-binding.js';

export type InstalledKind = 'cli' | 'skill' | 'mcp-tool' | 'dsh-plugin';
export interface FilePin { path: string; sha256: string }
export interface InstalledEntry {
  entryId: string; name: string; description: string; type: InstalledKind;
  source: string; revision: string; installationId: string; installedVersion: string;
  home: string; installedPath: string; observedAt: string;
  receipt: FilePin; files: FilePin[];
  binding: { kind: 'cli' | 'skill' | 'host'; path: string; suggestedToolName: string | null };
  requiredEnvironment: string[];
}
export interface IntakeIssue { entryId: string; type: string; reason: string }
export interface InstalledInventory {
  _locked: false; schemaVersion: 1; artifact: 'dsh-med-installed-inventory';
  generatedAt: string;
  source: { inventory: FilePin; reports: FilePin[] };
  installationRoots: string[];
  entries: InstalledEntry[];
  unavailable: IntakeIssue[];
}
export interface ImportOptions {
  inventoryPath: string; qaReportPaths: string[]; installationRoots: string[];
  entryIds?: string[];
  onProgress?: (checked: number, total: number) => void;
}
interface ScanCache { directories: Set<string>; pins: Map<string, Promise<FilePin>>; documents: Map<string, Promise<JsonObject>> }
const REVISION = /^[a-f0-9]{40}$/;
const RECEIPT_ID = /^(cli|skill|mcp|dsh-plugin)-[a-f0-9]{24}$/;

// 数据：字节；算法：生成明确标识来源文件的 SHA-256。
export function sha256(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

// 数据：JSON/Gzip 文件；算法：限制物理及解压大小，保留原文件摘要；大 Inventory 只解析一次。
async function readDocument(path: string, maxBytes: number): Promise<{ value: unknown; pin: FilePin }> {
  const absolute = resolve(path);
  const info = await lstat(absolute);
  assert(info.isFile() && !info.isSymbolicLink() && info.size <= maxBytes, '数据文件不存在、不是普通文件或超过大小预算');
  const bytes = await readFile(absolute);
  const content = bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes, { maxOutputLength: maxBytes }) : bytes;
  return { value: JSON.parse(content.toString('utf8')), pin: { path: absolute, sha256: sha256(bytes) } };
}

// 数据：待验证路径和部署指定根目录；算法：逐级拒绝符号链接及越界，不执行数据中的任意路径。
export async function ownedPath(path: string, roots: string[], kind: 'file' | 'directory', directories?: Set<string>): Promise<string> {
  const absolute = resolve(path);
  const root = roots.map((r) => resolve(r)).filter((r) => absolute.startsWith(r + sep)).sort((a, b) => b.length - a.length)[0];
  assert(root, '安装路径不在指定 installationRoots 内');
  if (!directories?.has(root)) {
    assert(await realpath(root) === root && (await lstat(root)).isDirectory(), '安装根目录必须是实际目录');
    directories?.add(root);
  }
  let cursor = root;
  for (const part of relative(root, absolute).split(sep)) {
    cursor = join(cursor, part);
    if (!directories?.has(cursor)) {
      const info = await lstat(cursor);
      assert(!info.isSymbolicLink(), '安装路径包含符号链接');
      if (info.isDirectory()) directories?.add(cursor);
    }
  }
  const info = await lstat(absolute);
  assert(kind === 'file' ? info.isFile() : info.isDirectory(), '安装文件或目录类型不匹配');
  return absolute;
}

// 数据：小型配置或启动文件；算法：在受管目录内读取并记录摘要，避免后续运行时静默切换文件。
async function pinFile(path: string, roots: string[], maxBytes = 4_000_000, directories?: Set<string>): Promise<FilePin> {
  const absolute = await ownedPath(path, roots, 'file', directories);
  assert((await lstat(absolute)).size <= maxBytes, '配置文件超过大小预算');
  return { path: absolute, sha256: sha256(await readFile(absolute)) };
}

// 数据：安装计划；算法：按 05 schema-v2 安装回执规则重算身份，不接受只改 ID 的回执。
export function receiptIdentity(plan: JsonObject): string {
  const details = object(plan.details, 'receipt.details');
  const values = [plan.type, plan.resolvedSource, plan.profile ?? null, plan.destination ?? null,
    ...['packageName', 'providerKind', 'providerPath', 'providerId', 'serverName', 'skill', 'entrypoint', 'version', 'integrity', 'sha256', 'stripComponents'].map((key) => details[key] ?? null)];
  return String(plan.type) + '-' + sha256(JSON.stringify(values)).slice(0, 24);
}

// 数据：安装路径；算法：定位其上层 DSH_HOME，不假定各安装组共用一个 home。
function installationHome(path: string, type: InstalledKind, details: JsonObject): string {
  if (type === 'cli') {
    const bin = dirname(resolve(text(details.shimPath, 'CLI shimPath')));
    assert(basename(bin) === 'bin' && basename(dirname(bin)) === 'dsh-med', 'CLI 启动器结构无效');
    const home = dirname(dirname(bin));
    assert(resolve(path).startsWith(join(home, 'dsh-med', 'providers', 'cli') + sep), 'CLI 安装产物不属于启动器所在 home');
    return home;
  }
  if (type === 'mcp-tool') {
    assert(basename(path) === 'cordis.patch.yml', 'MCP 安装产物必须是受管补丁');
    return dirname(resolve(path));
  }
  const parent = dirname(resolve(path));
  assert(basename(parent) === (type === 'skill' ? 'skills' : 'profiles'), '安装产物目录结构无效');
  return dirname(parent);
}

// 数据：已安装 Skill 目录；算法：保留原文件名大小写，只接受一个明确的 Skill Markdown 入口。
async function skillPath(directory: string): Promise<string> {
  const names = (await readdir(directory)).filter((name) => name.toLowerCase() === 'skill.md');
  assert(names.length === 1, 'Skill 入口缺失或存在大小写歧义');
  return join(directory, names[0]!);
}

// 数据：未知对象；算法：只检查容器，不深拷贝包含大量安装事实的整份 Inventory。
function record(value: unknown, label: string): Record<string, unknown> {
  assert(value !== null && typeof value === 'object' && !Array.isArray(value), label + ' 必须是对象');
  return value as Record<string, unknown>;
}

// 数据：单条 Inventory 与最新 QA；算法：核对 stable ID、修订、安装组、回执和实际产物，再生成运行绑定。
async function installedEntry(raw: Record<string, unknown>, rawQa: Record<string, unknown>, roots: string[], cache: ScanCache): Promise<InstalledEntry> {
  // 数据：同批次共享 Provider 文件；算法：只缓存本次导入快照，实际调用前仍重新检查。
  const pin = (path: string): Promise<FilePin> => {
    const key = resolve(path);
    if (!cache.pins.has(key)) cache.pins.set(key, pinFile(key, roots, 4_000_000, cache.directories));
    return cache.pins.get(key)!;
  };
  // 数据：已受管的小 JSON 文件；算法：复用本批次解析结果，避免每个 MCP Tool 重读同一回执。
  const readObject = (path: string): Promise<JsonObject> => {
    const key = resolve(path);
    if (!cache.documents.has(key)) cache.documents.set(key, readFile(key, 'utf8').then((bytes) => object(JSON.parse(bytes), 'installed metadata')));
    return cache.documents.get(key)!;
  };
  const entryId = text(raw.stable_id, 'stable_id', 2000);
  assert(rawQa.status === 'installed', 'qa_' + String(rawQa.status ?? 'missing'));
  assert(['source_ok', 'registry_ok'].includes(String(rawQa.qa_outcome)), 'qa_not_accepted');
  const type = text(raw.type, 'type') as InstalledKind;
  assert(['cli', 'skill', 'mcp-tool', 'dsh-plugin'].includes(type), '不支持的 Entry 类型');
  assert(rawQa.type === type, 'QA 类型与 Inventory 不匹配');
  const source = record(raw.source, 'source');
  const installation = record(raw.installation, 'installation');
  assert(rawQa.groupId === installation.group_id, 'QA 安装组与 Inventory 不匹配');
  const revision = text(source.revision, 'revision');
  assert(REVISION.test(revision) && rawQa.sourceRevision === revision, 'QA 来源修订与 Inventory 不匹配');
  const installedPath = resolve(text(rawQa.installedPath, 'installedPath'));
  const qaPlan = object(rawQa.plan, 'qa.plan');
  const home = installationHome(installedPath, type, object(qaPlan.details, 'qa.details'));
  await ownedPath(home, roots, 'directory', cache.directories);
  const installationId = text(rawQa.installationId, 'installationId');
  assert(RECEIPT_ID.test(installationId), '安装回执 ID 格式无效');
  const receiptPath = join(home, 'dsh-med', 'receipts', installationId + '.json');
  const receiptPin = await pin(receiptPath);
  const receipt = await readObject(receiptPath);
  assert(receipt.schemaVersion === 2 && receipt.installationId === installationId, '安装回执身份无效');
  assert(receipt.installedPath === installedPath, 'QA 安装路径与回执不匹配');
  const plan = object(receipt.plan, 'receipt.plan');
  assert(receiptIdentity(plan) === installationId && receiptIdentity(qaPlan) === installationId, '安装计划与回执身份不匹配');
  // QA 和回执都可能携带非身份字段；执行相关字段必须完全一致。
  const details = object(plan.details, 'receipt.details');
  const qaDetails = object(qaPlan.details, 'qa.details');
  assert(isDeepStrictEqual(json(details), json(qaDetails)), 'QA 与回执的执行配置不一致');
  assert(plan.resolvedSource === qaPlan.resolvedSource && plan.type === (type === 'mcp-tool' ? 'mcp' : type), '安装来源或类型不匹配');
  if (reviewedGeneratedMcpEntry(raw)) {
    const issue = generatedMcpPlanIssue(raw, plan); assert(!issue, issue);
  } else if (typeof plan.revision === 'string') assert(plan.revision === revision, '安装回执来源修订不匹配');
  const expectedVersion = installation.version;
  if (typeof expectedVersion === 'string' && expectedVersion.trim() && typeof details.version === 'string')
    assert(details.version === expectedVersion, '安装版本与 Inventory 不匹配');
  const files: FilePin[] = [];
  let binding: InstalledEntry['binding'];
  if (type === 'cli') {
    const command = text(details.shimPath, 'CLI shimPath');
    assert(details.targetPath === installedPath, 'CLI targetPath 不匹配');
    assert(resolve(command) === join(home, 'dsh-med', 'bin', text(details.commandName, 'commandName')), 'CLI 启动器不在受管 bin 目录');
    const shimPin = await pin(command);
    const shim = await readFile(command, 'utf8');
    assert(shim.includes('# dsh-med owner: ' + text(details.providerId, 'providerId')), 'CLI 启动器缺少对应所有权标记');
    await ownedPath(installedPath, roots, 'file', cache.directories);
    await access(command, constants.X_OK);
    files.push(shimPin);
    binding = { kind: 'cli', path: command, suggestedToolName: null };
  } else if (type === 'skill') {
    await ownedPath(installedPath, roots, 'directory', cache.directories);
    const markerPath = join(installedPath, '.dsh-med-owner.json');
    const markerPin = await pin(markerPath);
    const marker = await readObject(markerPath);
    assert(marker.installationId === installationId && marker.source === plan.resolvedSource, 'Skill 所有权标记不匹配');
    const skill = await pin(await skillPath(installedPath));
    files.push(markerPin, skill);
    binding = { kind: 'skill', path: skill.path, suggestedToolName: null };
  } else {
    await ownedPath(installedPath, roots, type === 'mcp-tool' ? 'file' : 'directory', cache.directories);
    let suggestedToolName: string | null = null;
    if (type === 'mcp-tool') {
      const tool = typeof rawQa.exposedName === 'string' ? rawQa.exposedName : text(raw.name, 'MCP tool name');
      assert(Array.isArray(rawQa.tools) && rawQa.tools.includes(tool), 'QA 未观测到目标 MCP 工具');
      const server = text(details.serverName, 'serverName');
      suggestedToolName = 'mcp__' + server + '__' + tool;
      files.push(await pin(installedPath));
    } else files.push(await pin(join(installedPath, 'package.json')));
    binding = { kind: 'host', path: installedPath, suggestedToolName };
  }
  const requiredEnvironment = details.requiredEnvRefs === undefined ? [] : details.requiredEnvRefs;
  assert(Array.isArray(requiredEnvironment) && requiredEnvironment.every((key) => typeof key === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)), '环境变量引用无效');
  return {
    entryId, name: text(raw.name, 'name'), description: typeof raw.description === 'string' ? raw.description : '',
    type, source: text(source.url ?? source.repository, 'source'), revision, installationId,
    installedVersion: typeof details.version === 'string' ? details.version : revision,
    home, installedPath, observedAt: text(rawQa.observedAt, 'observedAt'),
    receipt: receiptPin, files, binding, requiredEnvironment: requiredEnvironment as string[],
  };
}

// 数据：Inventory、按旧到新排列的 QA 报告及安装根；算法：精确关联并投影轻量安装清单，最新失败不回退为旧成功。
export async function importInstalledInventory(options: ImportOptions): Promise<InstalledInventory> {
  assert(options.qaReportPaths.length > 0 && options.qaReportPaths.length <= 20, '需要 1—20 份 QA 报告，按旧到新排列');
  assert(options.installationRoots.length > 0, '必须指定 installationRoots');
  const roots = options.installationRoots.map((root) => resolve(root));
  const inventory = await readDocument(options.inventoryPath, 768_000_000);
  const data = record(inventory.value, 'inventory');
  assert(['entry-inventory-v1', 'entry-inventory-demo-v0.14'].includes(String(data.schema_version)) && Array.isArray(data.entries), '需要 04 Entry Inventory v1 或 demo-v0.14 原始清单');
  const selected = options.entryIds ? new Set(options.entryIds) : null;
  assert(!selected || selected.size === options.entryIds!.length, 'entryIds 不能重复');
  const rows = new Map<string, Record<string, unknown>>();
  const allIds = new Set<string>();
  for (const entry of data.entries) {
    const row = record(entry, 'entry');
    const id = text(row.stable_id, 'stable_id', 2000);
    assert(!allIds.has(id), 'Inventory stable_id 重复'); allIds.add(id);
    if (!selected || selected.has(id)) {
      const source = record(row.source, 'source');
      const installation = record(row.installation, 'installation');
      rows.set(id, reviewedGeneratedMcpEntry(row) ? structuredClone(row) : { stable_id: id, type: row.type, name: row.name, description: row.description,
        source: { url: source.url, repository: source.repository, revision: source.revision },
        installation: { group_id: installation.group_id, version: installation.version } });
    }
  }
  data.entries = null; inventory.value = null; // 保留所需字段后释放数百 MB 的其余采集事实。
  for (const id of selected ?? []) assert(allIds.has(id), '选择的 Entry 不在 Inventory：' + id);
  const qa = new Map<string, Record<string, unknown>>();
  const reports: FilePin[] = [];
  for (const path of options.qaReportPaths) {
    const doc = await readDocument(path, 512_000_000);
    reports.push(doc.pin);
    const report = record(doc.value, 'qaReport');
    assert(Array.isArray(report.rows), 'QA report.rows 必须是数组');
    const seen = new Set<string>();
    for (const value of report.rows) {
      const row = record(value, 'qa.row');
      const id = text(row.stable_id, 'qa.stable_id', 2000);
      assert(!seen.has(id), '同一 QA 报告 stable_id 重复'); seen.add(id);
      if (rows.has(id)) qa.set(id, Object.fromEntries(['stable_id', 'groupId', 'type', 'sourceRevision', 'status', 'qa_outcome',
        'installedPath', 'installationId', 'plan', 'exposedName', 'tools', 'observedAt'].map((key) => [key, row[key]])));
    }
    report.rows = null; doc.value = null;
  }
  const entries: InstalledEntry[] = [];
  const unavailable: IntakeIssue[] = [];
  const cache: ScanCache = { directories: new Set(), pins: new Map(), documents: new Map() };
  let checked = 0;
  for (const [entryId, row] of rows) {
    try {
      const observation = qa.get(entryId);
      assert(observation, 'no_installation_observation');
      entries.push(await installedEntry(row, observation, roots, cache));
    } catch (error) {
      unavailable.push({ entryId, type: String(row.type), reason: error instanceof Error ? error.message : '安装绑定失败' });
    }
    options.onProgress?.(++checked, rows.size);
  }
  return { _locked: false, schemaVersion: 1, artifact: 'dsh-med-installed-inventory', generatedAt: new Date().toISOString(),
    source: { inventory: inventory.pin, reports }, installationRoots: roots, entries, unavailable };
}

// 数据：部署选择的轻量清单；算法：验证结构与唯一身份，实际回执及文件在绑定时再次检查。
export async function loadInstalledInventory(path: string): Promise<InstalledInventory> {
  const document = await readDocument(path, 32_000_000);
  const data = record(document.value, 'installedInventory');
  assert(data.schemaVersion === 1 && data.artifact === 'dsh-med-installed-inventory', '已安装清单格式无效');
  assert(Array.isArray(data.entries) && Array.isArray(data.unavailable), '已安装清单缺少条目');
  assert(Array.isArray(data.installationRoots) && data.installationRoots.length > 0, '已安装清单缺少受管根目录');
  const ids = new Set<string>();
  for (const value of data.entries) {
    const entry = record(value, 'installedEntry');
    const id = text(entry.entryId, 'entryId', 2000);
    assert(!ids.has(id), '已安装清单 ID 重复'); ids.add(id);
    assert(['cli', 'skill', 'mcp-tool', 'dsh-plugin'].includes(String(entry.type)), '已安装条目类型无效');
    assert(REVISION.test(text(entry.revision, 'revision')) && RECEIPT_ID.test(text(entry.installationId, 'installationId')), '已安装身份无效');
    for (const key of ['name', 'source', 'home', 'installedPath', 'installedVersion', 'observedAt']) text(entry[key], key);
    const binding = record(entry.binding, 'binding');
    assert(binding.kind === (entry.type === 'cli' ? 'cli' : entry.type === 'skill' ? 'skill' : 'host'), '运行绑定类型不匹配');
    text(binding.path, 'binding.path');
    assert(Array.isArray(entry.files) && Array.isArray(entry.requiredEnvironment), '安装文件或环境声明无效');
    for (const pin of [entry.receipt, ...entry.files]) {
      const file = record(pin, 'filePin');
      text(file.path, 'filePin.path'); assert(/^[a-f0-9]{64}$/.test(text(file.sha256, 'filePin.sha256')), '文件摘要无效');
    }
    assert(entry.requiredEnvironment.every((key) => typeof key === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)), '环境引用无效');
  }
  const source = record(data.source, 'manifest.source');
  record(source.inventory, 'manifest.source.inventory');
  assert(Array.isArray(source.reports), '缺少 QA 来源');
  return document.value as InstalledInventory;
}

// 数据：已安装绑定；算法：执行前重新核对回执和关键文件，卸载或替换后立即失效。
export async function verifyInstalledEntry(entry: InstalledEntry, roots: string[]): Promise<void> {
  for (const file of [entry.receipt, ...entry.files]) {
    const current = await pinFile(file.path, roots);
    assert(current.sha256 === file.sha256, '安装文件已改变：' + basename(file.path));
  }
  const receipt = object(JSON.parse(await readFile(entry.receipt.path, 'utf8')), 'receipt');
  const plan = object(receipt.plan, 'plan');
  const details = object(plan.details, 'details');
  assert(receipt.installationId === entry.installationId && receiptIdentity(plan) === entry.installationId, '安装回执身份已改变');
  assert(receipt.installedPath === entry.installedPath, '安装路径已改变');
  assert(entry.home === installationHome(entry.installedPath, entry.type, details), 'DSH_HOME 绑定无效');
  assert(resolve(entry.receipt.path) === join(entry.home, 'dsh-med', 'receipts', entry.installationId + '.json'), '回执路径不匹配');
  const expected = entry.type === 'cli' ? details.shimPath : entry.type === 'skill' ? await skillPath(entry.installedPath) : entry.installedPath;
  assert(entry.binding.path === expected, '运行入口与安装回执不匹配');
  await ownedPath(entry.installedPath, roots, ['skill', 'dsh-plugin'].includes(entry.type) ? 'directory' : 'file');
  if (entry.binding.kind !== 'host') {
    assert(entry.files.some((file) => file.path === entry.binding.path), '运行入口缺少摘要绑定');
    if (entry.type === 'cli') await access(entry.binding.path, constants.X_OK);
  }
}

// 数据：旧Git Plugin回执及当前包版本；算法：仅在旧清单以提交号代替版本时，从回执固定的link目录读取实际包元数据，并返回其摘要证据。
async function githubPluginVersion(entry: InstalledEntry, installation: Record<string, unknown>): Promise<{ version: string; pin: FilePin }> {
  await verifyInstalledEntry(entry, [entry.home]);
  const receipt = await readDocument(entry.receipt.path, 4 * 1024 * 1024);
  assert(receipt.pin.sha256 === entry.receipt.sha256, 'Installed receipt changed');
  const plan = record(record(receipt.value, 'receipt').plan, 'receipt plan'), details = record(plan.details, 'receipt details');
  assert(plan.type === 'dsh-plugin' && plan.revision === entry.revision && String(plan.resolvedSource).startsWith('github:'), 'Version fallback requires a pinned GitHub Plugin receipt');
  assert(typeof installation.package === 'string' && details.packageName === installation.package && entry.name === installation.package, 'Plugin package identity differs');
  assert(details.repository === entry.source && details.subpath === installation.package_directory, 'Plugin source directory differs');
  const dependency = details.profileDependency;
  assert(typeof dependency === 'string' && dependency.startsWith('link:') && isAbsolute(dependency.slice(5)), 'GitHub Plugin version requires the receipt-owned linked source');
  const profile = record((await readDocument(join(entry.installedPath, 'package.json'), 4 * 1024 * 1024)).value, 'profile manifest');
  assert(record(profile.dependencies, 'profile dependencies')[installation.package] === dependency, 'Profile dependency differs from receipt');
  const path = join(dependency.slice(5), 'package.json');
  await ownedPath(path, [entry.home], 'file');
  const actual = await readDocument(path, 4 * 1024 * 1024), metadata = record(actual.value, 'installed package');
  assert(metadata.name === installation.package && typeof metadata.version === 'string' && metadata.version.length > 0, 'Installed Plugin manifest lacks matching package/version');
  return { version: metadata.version, pin: actual.pin };
}

// 数据：当前原Entry、既有安装及可选证据收集器；算法：核对身份/修订/实际版本和制品，补充版本材料时一并固定其摘要。
export async function verifyInstalledEntrySource(entry: InstalledEntry, original: Record<string, unknown>, capture?: (pin: FilePin) => void): Promise<void> {
  const source = record(original.source, 'current source'), installation = record(original.installation, 'current installation');
  const repositoryKey = (value: unknown) => String(value).replace(/^https:\/\/github.com\//i, '').replace(/\.git\/?$|\/$/g, '').toLowerCase();
  assert(original.stable_id === entry.entryId && original.type === entry.type && source.revision === entry.revision && repositoryKey(source.repository) === repositoryKey(entry.source), 'Current Entry identity/revision differs from installation');
  if (entry.entryId.startsWith('entry:scverse/scanpy:generated:paper2agent-scanpy:')) {
    await ownedPath(entry.receipt.path, [entry.home], 'file');
    const document = await readDocument(entry.receipt.path, 4_000_000); assert(document.pin.sha256 === entry.receipt.sha256, 'Installed receipt changed');
    const plan = object(object(document.value, 'receipt').plan, 'receipt plan');
    const issue = generatedMcpPlanIssue(original, plan); assert(!issue, issue);
    capture?.(document.pin);
  }
  if (typeof installation.version === 'string' && installation.version) {
    if (installation.version !== entry.installedVersion && entry.type === 'dsh-plugin' && REVISION.test(entry.revision) && entry.installedVersion === entry.revision) {
      const actual = await githubPluginVersion(entry, installation);
      assert(installation.version === actual.version, 'Current Entry version differs from installation'); capture?.(actual.pin);
    } else assert(installation.version === entry.installedVersion, 'Current Entry version differs from installation');
  }
  const artifact = entryArtifactPin(original);
  if (typeof artifact === 'string') {
    await ownedPath(entry.receipt.path, [entry.home], 'file');
    const document = await readDocument(entry.receipt.path, 4_000_000); assert(document.pin.sha256 === entry.receipt.sha256, 'Installed receipt changed');
    const receipt = object(document.value, 'receipt'), details = object(object(receipt.plan, 'receipt plan').details, 'receipt details');
    assert([details.integrity, details.sha256].some(value => typeof value === 'string' && value.replace(/^sha256:/, '') === artifact.replace(/^sha256:/, '')), 'Current Entry artifact differs from installation');
  }
}
