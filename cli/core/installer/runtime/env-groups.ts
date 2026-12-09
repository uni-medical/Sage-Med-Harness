// LOCKED: false
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'

export const ENV_GROUP_IDS = ['py313-fastmcp2', 'py313-mcp1', 'py313-otel', 'py313-plain', 'skill', 'npm', 'other'] as const

export type EnvGroupId = (typeof ENV_GROUP_IDS)[number]

export const ENV_GROUP_BOOTSTRAP: Record<EnvGroupId, readonly string[]> = {
  'py313-fastmcp2': ['mcp>=1.23,<2', 'fastmcp>=2.13,<3'],
  'py313-mcp1': ['mcp[cli]==1.30.0'],
  'py313-otel': ['pydantic-ai[mcp]>=1.74,<2', 'opentelemetry-api>=1.33,<1.44', 'opentelemetry-sdk>=1.33,<1.44'],
  'py313-plain': [],
  skill: [],
  npm: [],
  other: [],
}

export const PYTHON_ENV_GROUPS = new Set<EnvGroupId>(['py313-fastmcp2', 'py313-mcp1', 'py313-otel', 'py313-plain'])

export function inferEnvGroup(input: {
  type?: string
  packageName?: string
  specifier?: string
  pythonRequirements?: readonly string[]
}): EnvGroupId {
  const type = String(input.type || '')
  const specifier = String(input.specifier || '')
  if (type === 'skill') return 'skill'
  if (specifier.startsWith('npm:')) return 'npm'
  if (type === 'dsh-plugin' || type === 'cli') return 'other'
  const reqs = input.pythonRequirements ?? []
  const blob = `${input.packageName ?? ''}\n${reqs.join('\n')}`.toLowerCase()
  const packageName = String(input.packageName || '').toLowerCase()
  if (packageName === 'tooluniverse' || /pypi:tooluniverse(?:@|\b)/i.test(specifier)) return 'py313-plain'
  if (/deepresearch|pydantic-ai|pydantic_ai|opentelemetry/.test(blob)) return 'py313-otel'
  const wantsLegacyMcp = reqs.some(item => /mcp(?:\[[^\]]+\])?\s*(?:<|>=.*<)\s*2/.test(item) || /mcp(?:\[[^\]]+\])?==\s*1\./.test(item))
  const wantsFastmcp = reqs.some(item => /^fastmcp\b/i.test(item.trim()))
  const wantsModernFastmcp = reqs.some(item => /^fastmcp(?:\[[^\]]+\])?\s*(?:==|>=|~=)\s*(?:[3-9]|[1-9]\d+)(?:\.|\s|,|;|$)/i.test(item.trim()))
  if (wantsLegacyMcp && !wantsFastmcp) return 'py313-mcp1'
  if (wantsFastmcp && !wantsModernFastmcp) return 'py313-fastmcp2'
  // Official mcp-server-* packages import McpError from mcp 1.x; mcp 2.2 renamed it to MCPError.
  if (type === 'mcp' && /^mcp-server-/.test(packageName) && !wantsFastmcp) return 'py313-mcp1'
  if (type === 'mcp' && (specifier.startsWith('pypi:') || reqs.length > 0 || /pypi|python/.test(blob))) return 'py313-plain'
  return 'other'
}

export function envGroupConcurrency(group: EnvGroupId): number {
  if (group === 'skill') return 1
  if (PYTHON_ENV_GROUPS.has(group)) return 2
  return 2
}

export function envGroupBaseRoot(home: string, group: EnvGroupId): string {
  return join(home, 'dsh-med', 'env-bases', group)
}

function bootstrapProbe(group: EnvGroupId): string {
  if (group === 'py313-fastmcp2') return 'import fastmcp, mcp'
  if (group === 'py313-mcp1') return 'import mcp.server.fastmcp'
  if (group === 'py313-otel') return 'from opentelemetry._events import Event; from pydantic_ai.mcp import MCPServerStdio; from importlib.metadata import version; raise SystemExit(0 if version("pydantic-ai").startswith("1.") else 1)'
  return 'import sys'
}

export async function prewarmPythonEnvGroups(
  home: string,
  groups: readonly EnvGroupId[],
  runner: (argv: string[], options: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }) => Promise<{ exitCode: number; stdout: string; stderr: string }>,
): Promise<EnvGroupId[]> {
  const wanted = [...new Set(groups.filter(group => PYTHON_ENV_GROUPS.has(group)))]
  const warmed: EnvGroupId[] = []
  await Promise.all(wanted.map(async group => {
    const root = envGroupBaseRoot(home, group)
    const venv = join(root, 'venv')
    const python = process.platform === 'win32' ? join(venv, 'Scripts', 'python.exe') : join(venv, 'bin', 'python')
    const ready = await runner([python, '-c', bootstrapProbe(group)], { cwd: home, timeoutMs: 30_000 }).catch(() => ({ exitCode: 1, stdout: '', stderr: '' }))
    if (ready.exitCode === 0) {
      warmed.push(group)
      return
    }
    await rm(venv, { recursive: true, force: true }).catch(() => undefined)
    await mkdir(root, { recursive: true })
    const launchers = process.platform === 'win32'
      ? [['py', '-3.13'], ['py', '-3.12'], ['py', '-3']]
      : process.platform === 'linux'
        ? [['python3.13'], ['python3.12'], ['/usr/bin/python3.13'], ['/usr/bin/python3.12'], ['python3']]
        : [['python3.13'], ['python3.12'], ['python3']]
    let created = { exitCode: 1, stdout: '', stderr: '' }
    for (const launcher of launchers) {
      // 数据：前一个解释器可能留下不完整的 venv；算法：每次创建前清理，禁止混合不同 Python 的二进制与配置。
      await rm(venv, { recursive: true, force: true })
      created = await runner([...launcher, '-m', 'venv', '--copies', venv], { cwd: home, timeoutMs: 600_000 }).catch(() => ({ exitCode: 1, stdout: '', stderr: '' }))
      if (created.exitCode === 0) break
    }
    if (created.exitCode !== 0) return
    const pins = ENV_GROUP_BOOTSTRAP[group]
    if (pins.length > 0) {
      const installed = await runner([python, '-m', 'pip', 'install', '--no-compile', '--upgrade', '--disable-pip-version-check', '--no-input', '--no-user', ...pins], {
        cwd: home,
        timeoutMs: 600_000,
      })
      if (installed.exitCode !== 0) return
    }
    const checked = await runner([python, '-c', bootstrapProbe(group)], { cwd: home, timeoutMs: 30_000 })
    if (checked.exitCode !== 0) return
    warmed.push(group)
  }))
  return warmed
}
