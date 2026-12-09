// LOCKED: false
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { keys, object, type JsonObject } from '../../common/json.js';
import type { InstalledEntry } from '../inventory/manifest.js';

// 数据：已绑定启动器及模型参数；算法：不经 shell 拼接执行，只传允许的环境变量，取消时停止进程组并等待关闭。
export async function executeInstalledCli(entry: InstalledEntry, input: unknown, directory: string, passEnvironment: string[], signal: AbortSignal, maxOutputBytes: number | null = 1_000_000): Promise<JsonObject> {
  signal.throwIfAborted();
  const args = object(input, 'CLI input');
  keys(args, ['args', 'stdin'], 'CLI input');
  assert(Array.isArray(args.args) && (maxOutputBytes === null || args.args.length <= 100)
    && args.args.every((arg) => typeof arg === 'string' && (maxOutputBytes === null || arg.length <= 10000) && !arg.includes('\0')), 'CLI args 无效');
  assert(args.stdin === undefined || (typeof args.stdin === 'string' && (maxOutputBytes === null || Buffer.byteLength(args.stdin) <= maxOutputBytes)), 'CLI stdin 超过预算');
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME,
    LANG: 'C.UTF-8', DSH_HOME: entry.home, PYTHONDONTWRITEBYTECODE: '1' };
  for (const name of passEnvironment) {
    assert(/^[A-Za-z_][A-Za-z0-9_]*$/.test(name), '环境变量名称无效');
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  for (const name of entry.requiredEnvironment) assert(env[name], '缺少运行环境变量：' + name);
  return new Promise((accept, reject) => {
    const child = spawn(entry.binding.path, args.args as string[], {
      cwd: directory, env, shell: false, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdout: Buffer[] = []; const stderr: Buffer[] = [];
    let bytes = 0; let failure: Error | undefined; let killTimer: ReturnType<typeof setTimeout> | undefined;
    // 数据：退出信号；算法：POSIX 终止整个子进程组，避免启动器留下后代进程。
    const kill = (value: NodeJS.Signals) => {
      if (!child.pid) return;
      try { if (process.platform === 'win32') child.kill(value); else process.kill(-child.pid, value); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') failure ??= new Error('无法终止 CLI 进程组'); }
    };
    // 数据：终止原因；算法：先请求退出，再升级终止，仍等待 close 才返回。
    const stop = (error: Error) => {
      failure ??= error;
      kill('SIGTERM');
      killTimer ??= setTimeout(() => kill('SIGKILL'), 1000);
    };
    const abort = () => stop(new Error('CLI cancelled'));
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    // 数据：输出片段及目标缓存；算法：限制两路输出总量，超限停止运行而不是静默截断。
    const collect = (chunk: Buffer, target: Buffer[]) => {
      bytes += chunk.length;
      if (maxOutputBytes !== null && bytes > maxOutputBytes) stop(new Error('CLI output_budget_exhausted'));
      else target.push(chunk);
    };
    child.stdout.on('data', (chunk: Buffer) => collect(chunk, stdout));
    child.stderr.on('data', (chunk: Buffer) => collect(chunk, stderr));
    child.stdin.on('error', (error: NodeJS.ErrnoException) => { if (error.code !== 'EPIPE') stop(error); });
    child.once('error', (error) => { failure ??= error; });
    child.once('close', (code, exitSignal) => {
      signal.removeEventListener('abort', abort); clearTimeout(killTimer);
      if (failure) { reject(failure); return; }
      const output = { exitCode: code, signal: exitSignal, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') };
      if (code !== 0) { reject(new Error('CLI exit=' + code + ': ' + output.stderr.slice(0, 2000))); return; }
      accept(output);
    });
    child.stdin.end(args.stdin ?? '');
  });
}
