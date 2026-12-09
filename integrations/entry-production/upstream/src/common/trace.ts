// LOCKED: false
import { appendFileSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { json, type Json } from './json.js';

export type Phase = 'input' | 'plan' | 'collect' | 'decide' | 'finish';
export interface TraceEvent {
  seq: number;
  timestamp: string;
  phase: Phase;
  event: string;
  data: Json;
}

export class my_logger {
  readonly events: TraceEvent[] = [];
  // 数据：可选的事件持久化函数；算法：每个运行实例拥有独立事件序列。
  constructor(private readonly sink?: (event: TraceEvent) => void) {}

  // 数据：阶段、事件与实际数据；算法：先持久化再接受事件，写入失败不宣称记录成功。
  record(phase: Phase, event: string, data: unknown): void {
    const entry: TraceEvent = { seq: this.events.length + 1, timestamp: new Date().toISOString(), phase, event, data: json(data) };
    this.sink?.(structuredClone(entry));
    this.events.push(entry);
  }
}

export class RunStore {
  readonly runId: string;
  readonly directory: string;
  readonly logger: my_logger;
  // 数据：调用方指定的输出根目录；算法：用随机运行 ID 独占新目录，不采用模型提供的文件名。
  constructor(root: string) {
    this.runId = randomUUID();
    mkdirSync(resolve(root), { recursive: true });
    this.directory = join(resolve(root), this.runId);
    mkdirSync(this.directory);
    this.logger = new my_logger((event) => appendFileSync(join(this.directory, 'trace.jsonl'), JSON.stringify(event) + '\n'));
  }

  // 数据：已结束的运行；算法：写临时文件后原子替换结果，保留先前逐步记录。
  save(result: unknown): void {
    const pending = join(this.directory, 'result.pending.json');
    writeFileSync(pending, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
    renameSync(pending, join(this.directory, 'result.json'));
  }
}
