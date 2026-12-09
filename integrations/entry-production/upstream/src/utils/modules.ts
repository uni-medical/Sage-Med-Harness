// LOCKED: false
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// 数据：部署者指定的模块目录与入口；算法：按绝对路径加载外部运行时，动态模块类型由各适配器约束。
export async function dependency(modules: string, entry: string): Promise<any> {
  return import(pathToFileURL(join(modules, entry)).href);
}
