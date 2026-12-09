// LOCKED: false
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { keys, object, type JsonObject } from '../../common/json.js';
import { describeInstalledEntry } from './description.js';
import { executeInstalledCli } from '../cli/installed.js';
import { sha256, verifyInstalledEntry } from './manifest.js';
import type { CapabilityProvider, MountedCapability } from '../../agent/ports.js';
import type { RuntimeConfig } from '../../common/config.js';
import type { InstalledInventory } from './manifest.js';
import { InstalledMcp } from '../mcp/client.js';

export interface InstalledHostBinding {
  installationId: string; toolName: string;
  capabilityIds?: string[];
  describe(): { name: string; description: string; parameters: JsonObject } | undefined;
  execute(args: JsonObject, signal: AbortSignal): Promise<JsonObject>;
}

export class InstalledCapabilities implements CapabilityProvider {
  private readonly mcp: InstalledMcp;
  // 数据：已安装清单及部署目录；算法：能力适配器拥有 MCP 连接，Agent 不读取安装细节。
  constructor(private readonly scaffolds: { manifest: InstalledInventory }, private readonly config: RuntimeConfig, private readonly directory: string,
    private readonly hostBindings: Record<string, InstalledHostBinding> = {}) {
    this.mcp = new InstalledMcp(config.dshNodeModules, scaffolds.manifest.installationRoots, directory, config.passEnvironment, config.timeoutMs === null);
  }
  // 数据：所选条目；算法：核对安装，返回统一的能力接口，将类型分派限制在安装适配层。
  async mount(entryId: string, signal: AbortSignal): Promise<MountedCapability> {
    signal.throwIfAborted();
    const entry = this.scaffolds.manifest.entries.find(e => e.entryId === entryId);
    assert(entry, '安装清单缺少所选能力');
    const verify = () => verifyInstalledEntry(entry, this.scaffolds.manifest.installationRoots);
    await verify();
    for (const key of entry.requiredEnvironment) assert(this.config.passEnvironment.includes(key) && process.env[key], '缺少运行配置：' + key);
    const source = { source: entry.source, revision: entry.revision, installationId: entry.installationId };
    const host = this.hostBindings[entryId];
    if (host) {
      assert(entry.binding.kind === 'host' && host.installationId === entry.installationId && host.toolName !== 'medical_agent_run', 'Installed host binding identity differs');
      const definition = host.describe(); assert(definition && definition.name === host.toolName, 'Installed host tool is not visible in the declared scope');
      const parameters = object(definition.parameters, 'host tool parameters'); assert(parameters.type === 'object', 'Host tool parameters must declare an object');
      const id = 'inventory_host_' + sha256(entryId).slice(0, 20); assert(host.toolName !== id, 'Host tool binding cannot recurse');
      const schemaDigest = sha256(JSON.stringify(parameters));
      const verifyHost = async () => {
        await verify(); const current = host.describe();
        assert(current && current.name === host.toolName && sha256(JSON.stringify(current.parameters)) === schemaDigest, 'Installed host tool disappeared or changed schema');
      };
      const asset: JsonObject = { id, entryId, description: definition.description, parameters, ...source, form: entry.type,
        hostToolName: host.toolName, coveredCapabilityIds: host.capabilityIds ?? [], receiptSha256: entry.receipt.sha256, usage: 'invoke' };
      return { kind: 'host-tool', asset, source, verify: verifyHost,
        async execute(args, callSignal) { await verifyHost(); callSignal.throwIfAborted(); return host.execute(args, callSignal); } };
    }
    if (entry.type === 'cli' || entry.type === 'skill') {
      const id = 'inventory_' + entry.type + '_' + sha256(entryId).slice(0, 20);
      const asset = object(describeInstalledEntry(entry, this.scaffolds.manifest, id, this.config.timeoutMs === null), 'asset');
      return { kind: entry.type, asset, source, verify,
        // 数据：统一参数与信号；算法：CLI 执行已有启动器，Skill 只读取指南。
        execute: async (args, callSignal) => {
          callSignal.throwIfAborted();
          if (entry.type === 'cli') return executeInstalledCli(entry, args, this.directory, this.config.passEnvironment, callSignal, this.config.timeoutMs === null ? null : 1_000_000);
          keys(args, [], 'skill input');
          return { kind: 'guidance', text: await readFile(entry.binding.path, 'utf8'), path: entry.binding.path };
        } };
    }
    if (entry.type === 'mcp-tool') {
      const live = await this.mcp.mount(entry, signal);
      const asset: JsonObject = { id: 'inventory_mcp_' + sha256(entryId).slice(0, 20), entryId,
        description: live.description, parameters: live.parameters, ...source,
        receiptSha256: entry.receipt.sha256, version: entry.installedVersion, form: 'mcp', usage: 'invoke' };
      return { kind: 'mcp-tool', asset, source, verify, execute: live.execute };
    }
    throw new Error('已安装 Plugin 的服务依赖当前宿主 profile，请通过已有 installedInventory.hostBindings 接口挂载后使用');
  }
  // 数据：本适配器启动的连接；算法：结束所有 MCP 子进程，不改动安装环境。
  async close(): Promise<void> { await this.mcp.close(); }
}
