// LOCKED: false
import type { CapabilityAsset } from '../../agent/legacy/contracts.js';
import type { JsonObject } from '../../common/json.js';
import type { InstalledEntry, InstalledInventory } from './manifest.js';

const CLI_SCHEMA: JsonObject = { type: 'object', properties: {
  args: { type: 'array', items: { type: 'string' }, maxItems: 100 },
  stdin: { type: 'string', maxLength: 1000000 },
}, required: ['args'], additionalProperties: false };

// 数据：已核对的安装身份与清单来源；算法：生成与宿主无关的能力描述，供插件和任务入口共用。
export function describeInstalledEntry(entry: InstalledEntry, manifest: InstalledInventory, id: string, maximumLimits = false): CapabilityAsset {
  const local = entry.binding.kind !== 'host';
  const parameters = local ? entry.type === 'cli' ? maximumLimits ? { type: 'object', properties: {
    args: { type: 'array', items: { type: 'string' } }, stdin: { type: 'string' },
  }, required: ['args'], additionalProperties: false } : CLI_SCHEMA : { type: 'object', properties: {}, additionalProperties: false } : {};
  return {
    id, description: entry.name + '：' + (entry.description || '来自已安装 Inventory 的能力') +
      (entry.type === 'cli' ? '；通过 args 数组和可选 stdin 调用已安装 CLI，可先用 --help 查看命令。' : entry.type === 'skill' ? '；仅加载使用指南，不表示任务执行成功。' : ''),
    forms: [entry.type === 'mcp-tool' ? 'mcp' : entry.type === 'dsh-plugin' ? 'plugin' : entry.type],
    usage: entry.type === 'skill' ? 'load' : 'invoke', source: entry.source, version: entry.installedVersion, parameters,
    provenance: {
      inventoryEntryId: entry.entryId, sourceRevision: entry.revision, installationId: entry.installationId,
      receiptPath: entry.receipt.path, receiptSha256: entry.receipt.sha256, observedAt: entry.observedAt,
      inventorySha256: manifest.source.inventory.sha256, qaReportSha256: manifest.source.reports.map((pin) => pin.sha256),
      verification: 'receipt-and-files-checked', scientificValidity: 'not_assessed',
    },
  };
}
