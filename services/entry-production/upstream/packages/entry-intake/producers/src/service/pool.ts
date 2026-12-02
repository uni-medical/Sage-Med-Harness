// LOCKED: false
import assert from 'node:assert/strict';
import { mkdir, readFile, rename, rm } from 'node:fs/promises';
import { resolve, relative, isAbsolute, join, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { hash, record, stableJson, readRegularFile, readBoundFile, writeArtifact, type RecordValue } from '../../../../medical-entry-common/src/index.js';
import { verifyMaterials, type ProductionMaterial } from './materials.js';
import type { PreparedEntry } from './entry.js';

export interface PoolEntry { entry: RecordValue; materials: ProductionMaterial[]; carrier: ProductionMaterial; version: string; directory: string }
export interface AvailabilityReceipt { stable_id: string; version: string; policyDigest: string; environmentDigest: string; report: { path: string; sha256: string }; available: boolean; missing: string[] }
interface PoolIndex { _locked: false; nextId: number; entries: Record<string, { id: number; version: string; receipt: AvailabilityReceipt | null }> }

/** 数据：回执与实际报告；算法：核对报告和全部执行证据的真实字节，不沿用缺失或被改写的报告。 */
async function receiptReport(root: string, receipt: AvailabilityReceipt): Promise<RecordValue> {
  assert(receipt.report.path.startsWith('attempts/') && !receipt.report.path.split('/').includes('..'), 'invalid_report_path');
  const path = join(root, receipt.report.path), bytes = await readRegularFile(path, 32_000_000); assert(hash(bytes) === receipt.report.sha256, 'promotion_report_changed');
  const report = record(JSON.parse(bytes.toString()), 'report');
  assert(report.stable_id === receipt.stable_id && report.version === receipt.version && report.policyDigest === receipt.policyDigest && report.environmentDigest === receipt.environmentDigest, 'promotion_binding_changed');
  assert(Array.isArray(report.files), 'execution_evidence_manifest_missing');
  for (const raw of report.files) { const file = record(raw, 'execution file', ['path', 'sha256']); assert(typeof file.path === 'string' && typeof file.sha256 === 'string', 'invalid_execution_file'); await readBoundFile(dirname(path), { path: file.path, sha256: file.sha256 }, 32_000_000); }
  return report;
}

/** 数据：产物池根目录与标准Inventory位置；算法：目录隔离、原子索引、内容寻址版本，状态只存旁路。 */
export class GeneratedEntryPool {
  readonly root: string; readonly archiveRoot: string;
  private writing: Promise<unknown> = Promise.resolve();
  /** 数据：部署目录；算法：启动时先拒绝覆盖标准Inventory或目录包含关系。 */
  constructor(root: string, protectedPaths: string[]) {
    this.root = resolve(root); this.archiveRoot = join(this.root, 'materials');
    for (const path of protectedPaths) {
      const target = resolve(path), part = relative(target, this.root), back = relative(this.root, target);
      assert(part && back && (part === '..' || part.startsWith('../') || isAbsolute(part)) && (back === '..' || back.startsWith('../') || isAbsolute(back)), 'generated_pool_overlaps_standard_inventory');
    }
  }
  /** 数据：待初始化目录；算法：固定内部结构，初次索引按原子文件创建，拒绝符号链接目录。 */
  async initialize(): Promise<void> {
    await mkdir(this.root, { recursive: true });
    const { realpath } = await import('node:fs/promises'); assert(await realpath(this.root) === this.root, 'pool_symlink_not_allowed');
    for (const directory of ['materials', 'versions', 'drafts', 'attempts']) { await mkdir(join(this.root, directory), { recursive: true }); assert(await realpath(join(this.root, directory)) === join(this.root, directory), 'pool_symlink_not_allowed'); }
    try { await writeArtifact(this.root, 'index.json', { _locked: false, nextId: 1, entries: {} }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }
  /** 数据：当前索引；算法：每次重读，不复用内存中的可用性结论。 */
  private async index(): Promise<PoolIndex> { return JSON.parse((await readRegularFile(join(this.root, 'index.json'), 16_000_000)).toString()) as PoolIndex; }
  /** 数据：一次池内更新；算法：跨进程排他锁与原子替换，失败保留旧索引，禁止修改标准库。 */
  private async update<T>(operation: (index: PoolIndex) => Promise<T>): Promise<T> {
    const prior = this.writing;
    const operationResult = prior.catch(() => undefined).then(() => this.writeIndex(operation));
    this.writing = operationResult; return operationResult;
  }
  /** 数据：单次索引更新；算法：同进程排队后申请跨进程锁，异常不清除其他进程的锁。 */
  private async writeIndex<T>(operation: (index: PoolIndex) => Promise<T>): Promise<T> {
    const lock = join(this.root, '.write-lock'); await mkdir(lock);
    try {
      const index = await this.index(), result = await operation(index), name = 'index-' + randomUUID() + '.json';
      await writeArtifact(this.root, name, index); await rename(join(this.root, name), join(this.root, 'index.json')); return result;
    } finally { await rm(lock, { recursive: true, force: true }); }
  }
  /** 数据：已核对的原Entry；算法：分配池内整数ID，同内容幂等，变化后清除可用回执。 */
  async save(prepared: PreparedEntry): Promise<RecordValue> {
    await verifyMaterials(this.archiveRoot, prepared.materials);
    return this.update(async index => {
      const stableId = String(prepared.entry.stable_id), prior = index.entries[stableId], entry = { ...prepared.entry, id: prior?.id ?? index.nextId++ };
      const payload = { entry, materials: prepared.materials, carrier: prepared.carrier }, version = hash(stableJson(payload)), directory = join(this.root, 'versions', version);
      await mkdir(directory, { recursive: true });
      try { await writeArtifact(directory, 'entry.json', payload); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; assert(hash(await readFile(join(directory, 'entry.json'))) === version, 'entry_version_changed'); }
      index.entries[stableId] = { id: Number(entry.id), version, receipt: prior?.version === version ? prior.receipt : null }; return entry;
    });
  }
  /** 数据：稳定ID；算法：核对当前版本记录与材料，返回实际原字段对象。 */
  async read(stableId: string, live = true): Promise<PoolEntry> {
    assert(stableId.startsWith('entry:'), 'invalid_stable_id');
    const row = (await this.index()).entries[stableId]; assert(row && /^[a-f0-9]{64}$/.test(row.version), 'generated_entry_not_found');
    const directory = join(this.root, 'versions', row.version), bytes = await readRegularFile(join(directory, 'entry.json'), 32_000_000);
    assert(hash(bytes) === row.version, 'entry_version_changed');
    const payload = JSON.parse(bytes.toString()) as Omit<PoolEntry, 'version' | 'directory'>; assert(payload.entry.stable_id === stableId && payload.entry.id === row.id, 'entry_identity_changed');
    await verifyMaterials(this.archiveRoot, payload.materials, live); return { ...payload, version: row.version, directory };
  }
  /** 数据：代码计算的检查回执；算法：只接受仍是当前版本且报告字节固定的结果，检查期间变更则拒绝晋级。 */
  async record(receipt: AvailabilityReceipt): Promise<void> {
    const current = await this.read(receipt.stable_id); assert(current.version === receipt.version, 'entry_changed_during_promotion');
    await this.update(async index => { const row = index.entries[receipt.stable_id]; assert(row?.version === receipt.version, 'entry_changed_during_promotion'); row.receipt = structuredClone(receipt); });
  }
  /** 数据：当前检查绑定；算法：重复无变化请求复用完整回执，不重复花模型请求和执行相同检查。 */
  async lastReceipt(stableId: string, policyDigest: string, environmentDigest: string): Promise<AvailabilityReceipt | null> {
    const row = (await this.index()).entries[stableId], receipt = row?.receipt;
    if (!receipt || receipt.version !== row.version || receipt.policyDigest !== policyDigest || receipt.environmentDigest !== environmentDigest) return null;
    try {
      await this.read(stableId);
      await receiptReport(this.root, receipt);
      return receipt;
    } catch { return null; }
  }
  /** 数据：当前政策、环境和检查报告；算法：取用前重核全部摘要，失效条目不进入独立可用清单。 */
  async available(policyDigest: string, environmentDigest: string): Promise<RecordValue[]> {
    const result: RecordValue[] = [];
    for (const [stableId, row] of Object.entries((await this.index()).entries)) {
      try {
        const receipt = row.receipt; if (!receipt?.available || receipt.policyDigest !== policyDigest || receipt.environmentDigest !== environmentDigest) continue;
        const report = await receiptReport(this.root, receipt); assert(report.available === true && report.status === 'pass' && Array.isArray(report.missing) && !report.missing.length, 'promotion_status_changed');
        const current = await this.read(stableId); assert(current.version === receipt.version, 'promotion_version_changed'); result.push(current.entry);
      } catch { /* 失效或缺失是不可用，不沿用历史passed。 */ }
    }
    return result;
  }
  /** 数据：当前可用性绑定；算法：供双池搜索读取经字节核验的Entry、标签和真实接口，禁止草稿进入候选。 */
  async catalog(policyDigest: string, environmentDigest: string): Promise<{ current: PoolEntry; receipt: AvailabilityReceipt; report: RecordValue }[]> {
    const rows: { current: PoolEntry; receipt: AvailabilityReceipt; report: RecordValue }[] = [];
    for (const entry of await this.available(policyDigest, environmentDigest)) {
      const id = String(entry.stable_id), receipt = await this.lastReceipt(id, policyDigest, environmentDigest);
      if (!receipt?.available) continue;
      try {
        const current = await this.read(id), report = await receiptReport(this.root, receipt);
        assert(current.version === receipt.version && report.available === true && report.status === 'pass', 'catalog_changed');
        rows.push({ current, receipt, report });
      } catch { /* 正在变化的条目不沿用旧可用结论。 */ }
    }
    return rows;
  }
}
