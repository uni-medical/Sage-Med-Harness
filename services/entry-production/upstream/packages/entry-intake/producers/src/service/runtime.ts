// LOCKED: false
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { basename, join, isAbsolute } from 'node:path';
import { hash, record, stableJson, type RecordValue, type FileReference } from '../../../../medical-entry-common/src/index.js';
import { executeFixedProgram } from '../../../quality/src/runners.js';
import type { BusinessCase } from '../../../quality/src/contracts.js';
import type { GeneratedRuntime } from './quality.js';

export interface ProgramRuntimeConfig {
  id: string; version: string; name: string; carrierPath: string; command: string; prefixArgs?: string[];
  environmentFiles: FileReference[]; reference: { description: string; version: string; cases: BusinessCase[] };
}

/** 数据：部署侧登记的单文件CLI和独立参考；算法：复制已固定源码，在新目录用--describe核对接口，以JSON参数实际调用并归档进程输出。 */
export function createProgramRuntime(config: ProgramRuntimeConfig): GeneratedRuntime {
  assert(isAbsolute(config.command), 'trusted_program_requires_absolute_command');
  return { id: config.id, version: config.version, type: 'cli', name: config.name, carrierPath: config.carrierPath,
    configuration: { command: config.command, prefixArgs: config.prefixArgs ?? [] },
    environmentFiles: [...config.environmentFiles, { path: config.command, sha256: hash(readFileSync(config.command)) }], reference: structuredClone(config.reference),
    async open({ materials, directory, signal }) {
      const material = materials.find(material => material.location.path === config.carrierPath); assert(material?.reusable, 'configured_program_carrier_missing');
      assert(hash(material.content) === material.sha256, 'configured_program_changed');
      const file = basename(config.carrierPath); assert(file && !['.', '..'].includes(file), 'invalid_program_file');
      await writeFile(join(directory, file), material.content, { flag: 'wx', mode: 0o600 }); let count = 0;
      // 数据：实际程序参数；算法：固定程序、禁用shell、清空继承密钥环境，逐次保留stdout/stderr/退出状态。
      const run = async (args: string[], runSignal: AbortSignal): Promise<unknown> => {
        const result = await executeFixedProgram(config.command, [...(config.prefixArgs ?? []), file, ...args], directory,
          { PATH: process.env.PATH, HOME: directory, TMPDIR: directory, LANG: 'C.UTF-8' }, runSignal);
        await writeFile(join(directory, `process-${++count}.json`), stableJson(result), { flag: 'wx', mode: 0o600 });
        assert(result.code === 0, 'program_exit_' + result.code); return JSON.parse(result.stdout);
      };
      const described = record(await run(['--describe'], signal), 'actual program interface', ['name', 'input', 'output']);
      assert(described.name === config.name, 'program_name_mismatch');
      return { interface: { type: 'cli', name: config.name, input: described.input, output: described.output },
        facts: { carrierSha256: material.sha256, isolation: 'fresh-workdir-and-explicit-environment', osSandbox: false, startupCalls: 1 },
        invoke: async (args: RecordValue, invokeSignal: AbortSignal) => run([stableJson(args)], invokeSignal),
        close: async () => undefined };
    } };
}
