// LOCKED: false
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { InstallPlan } from '../engine/types.js'
import { repoPath } from '../../shared/paths.js'

export const toolUniverseBoltz = {
  id: 'boltz',
  serverName: 'tooluniverse-boltz',
  tools: ['boltz2_docking'] as readonly string[],
  module: 'tooluniverse.boltz_tool',
  moduleSha256: '114f328366f1224ce5bcd4a2e9812748bd7be9378a5fbe3d264c495423dd1bce',
  requirements: ['mcp==1.30.0'],
  directories: {},
  optionalEnvRefs: [],
  toolCallTimeoutMs: 1_220_000,
} as const

export const toolUniverseBoltzEngine = {
  packageName: 'boltz',
  entrypoint: 'boltz',
  version: '2.2.1',
  revision: 'cb04aeccdd480fd4db707f0bbafde538397fa2ac',
  wheelFilename: 'boltz-2.2.1-py3-none-any.whl',
  wheelUrl: 'https://files.pythonhosted.org/packages/98/55/3eb80fdcf250a0d7bcfcccb584cae200d820fcc158dcdf3f2dbfa4662811/boltz-2.2.1-py3-none-any.whl',
  integrity: 'sha256:b8c62bbdede1922931d9203118f62c858f11aa699bf91fd4c05a5ed6a6d8b4fc',
  moduleSha256: 'b5ded4dac1552af2e079c335d56e64ea580b4d5ca0202a9542385ce3e318c3b3',
  directory: 'boltz-engine',
} as const

export const toolUniverseBoltzTorch = {
  filename: 'torch-2.15.0+cpu-cp312-cp312-manylinux_2_28_x86_64.whl',
  url: 'https://download-r2.pytorch.org/whl/cpu/torch-2.15.0%2Bcpu-cp312-cp312-manylinux_2_28_x86_64.whl',
  integrity: 'sha256:0955c7e3446326293f48af18fad67872fa31dee5a36a87690eb9e5be8b465be3',
  revision: 'd0f2af8b66b20da4baa50644c0cd3f887a2eae2e',
  bytes: 209530490,
  downloadParts: 12,
} as const

export const toolUniverseBoltzTorchWin312 = {
  filename: 'torch-2.15.0+cpu-cp312-cp312-win_amd64.whl',
  url: 'https://download-r2.pytorch.org/whl/cpu/torch-2.15.0%2Bcpu-cp312-cp312-win_amd64.whl',
  integrity: 'sha256:5af9fb357790db09e62484b12032304f046c22c4b1895ca88c4cf5987ea369ca',
  revision: 'd0f2af8b66b20da4baa50644c0cd3f887a2eae2e',
  bytes: 126627285,
  downloadParts: 12,
} as const

export const toolUniverseBoltzTorchWin311 = {
  filename: 'torch-2.15.0+cpu-cp311-cp311-win_amd64.whl',
  url: 'https://download-r2.pytorch.org/whl/cpu/torch-2.15.0%2Bcpu-cp311-cp311-win_amd64.whl',
  integrity: 'sha256:773a685c0210c9c29e0ff4b6bc7f5ff98d3f7fa5853d62770c83babd75adf8c4',
  revision: 'd0f2af8b66b20da4baa50644c0cd3f887a2eae2e',
  bytes: 126609420,
  downloadParts: 12,
} as const

export function toolUniverseBoltzTorchFor(platform: string, pythonMinor: '3.11' | '3.12' = '3.12') {
  if (platform === 'win32-x64') return pythonMinor === '3.11' ? toolUniverseBoltzTorchWin311 : toolUniverseBoltzTorchWin312
  return toolUniverseBoltzTorch
}

export const toolUniverseBoltzEngineRequirements = [
  'antlr4-python3-runtime==4.9.3',
  'fairscale==0.4.13',
  'modelcif==1.2',
  'numpy==1.26.4',
  'torch==2.15.0+cpu',
] as const

export function isToolUniverseBoltzEngine(artifact: {
  type?: string; packageName?: string; version?: string; entrypoint?: string; integrity?: string
}): boolean {
  const engine = toolUniverseBoltzEngine
  return artifact.type === 'cli' && artifact.packageName === engine.packageName
    && artifact.version === engine.version && artifact.entrypoint === engine.entrypoint && artifact.integrity === engine.integrity
}

export function toolUniverseBoltzEnginePlan(provider: string): InstallPlan {
  const engine = toolUniverseBoltzEngine
  const source = 'pypi:boltz@2.2.1?entrypoint=boltz'
  return {
    type: 'cli',
    requestedSource: source,
    resolvedSource: source,
    revision: engine.revision,
    verification: 'catalog-reviewed',
    requiresAllowUnreviewed: false,
    actions: [],
    warnings: [],
    details: {
      providerKind: 'pypi',
      providerPath: join(provider, engine.directory),
      packageName: engine.packageName,
      entrypoint: engine.entrypoint,
      version: engine.version,
      wheelFilename: engine.wheelFilename,
      wheelUrl: engine.wheelUrl,
      integrity: engine.integrity,
      pythonRequirements: [...toolUniverseBoltzEngineRequirements],
    },
  }
}

export const toolUniverseBoltzLauncher = [
  '#!/bin/sh',
  'set -eu',
  'export NUMBA_CACHE_DIR="${0%/*}/../boltz-cache"',
  'export PYTHONDONTWRITEBYTECODE=1',
  'if [ "${1:-}" = predict ]; then set -- "$@" --accelerator cpu; fi',
  'exec "${0%/*}/../boltz-engine/venv/bin/python" -B -I -m boltz.main "$@"',
  '',
].join('\n')

export const toolUniverseBoltzWindowsLauncher = [
  '@echo off',
  'setlocal',
  'set "NUMBA_CACHE_DIR=%~dp0..\\boltz-cache"',
  'set "PYTHONDONTWRITEBYTECODE=1"',
  'if /I "%~1"=="predict" (',
  '  "%~dp0..\\boltz-engine\\venv\\Scripts\\python.exe" -B -I -m boltz.main %* --accelerator cpu',
  ') else (',
  '  "%~dp0..\\boltz-engine\\venv\\Scripts\\python.exe" -B -I -m boltz.main %*',
  ')',
  '',
].join('\r\n')

export function toolUniverseBoltzLauncherFor(platform: string) {
  return platform === 'win32-x64'
    ? { filename: 'boltz.cmd', content: toolUniverseBoltzWindowsLauncher }
    : { filename: 'boltz', content: toolUniverseBoltzLauncher }
}

export function toolUniverseBoltzProgram(): string {
  const frozenText = readFileSync(repoPath('installTooluniverseBoltz'), 'utf8').replace(/\r\n/g, '\n')
  if (createHash('sha256').update(frozenText, 'utf8').digest('hex') !== '7020f7e07ef988ca09b261f123a8b687767cfad7c739e8affec3051be5bf2870') {
    throw new Error('The ToolUniverse Boltz2 configuration differs from its reviewed source')
  }
  return String.raw`import asyncio
import contextlib
import hashlib
import importlib.metadata
import json
import os
from pathlib import Path
import subprocess
import sys
from types import SimpleNamespace

module = Path(importlib.metadata.distribution("tooluniverse").locate_file("tooluniverse/boltz_tool.py"))
if importlib.metadata.version("tooluniverse") != "1.5.1" or hashlib.sha256(module.read_bytes()).hexdigest() != "${toolUniverseBoltz.moduleSha256}":
    raise RuntimeError("Unexpected ToolUniverse Boltz2 implementation")

provider = Path(sys.executable).parents[2]
is_win = os.name == "nt"
launcher = provider / "boltz-launch" / ("boltz.cmd" if is_win else "boltz")
engine = provider / "boltz-engine" / "venv" / ("Scripts" if is_win else "bin") / ("python.exe" if is_win else "python")
cache = provider / "boltz-cache"
expected_launcher_sha = "${createHash('sha256').update(toolUniverseBoltzWindowsLauncher).digest('hex')}" if is_win else "${createHash('sha256').update(toolUniverseBoltzLauncher).digest('hex')}"
if not cache.is_dir() or cache.resolve() != cache:
    raise RuntimeError("Expected the managed Boltz2 cache directory")
if not engine.is_file() or engine.resolve() != engine:
    raise RuntimeError("Expected the reviewed Boltz2 environment")
if launcher.resolve() != launcher or hashlib.sha256(launcher.read_bytes()).hexdigest() != expected_launcher_sha:
    raise RuntimeError("Expected the reviewed Boltz2 launcher")
os.environ["PATH"] = str(launcher.parent) + os.pathsep + os.environ.get("PATH", "")

with contextlib.redirect_stdout(sys.stderr):
    from mcp import types
    from mcp.server import Server
    from mcp.server.stdio import stdio_server
    import tooluniverse.boltz_tool as boltz_module
    from tooluniverse.boltz_tool import Boltz2DockingTool

if is_win:
    _orig_run = subprocess.run
    def _run_boltz(argv, *args, **kwargs):
        if isinstance(argv, (list, tuple)) and len(argv) > 0 and str(argv[0]) == "boltz":
            rest = list(argv[1:])
            if rest[:1] == ["predict"] and "--accelerator" not in rest:
                rest.extend(["--accelerator", "cpu"])
            env = dict(kwargs.pop("env", None) or os.environ)
            env["NUMBA_CACHE_DIR"] = str(cache)
            env["PYTHONDONTWRITEBYTECODE"] = "1"
            return _orig_run([str(engine), "-B", "-I", "-m", "boltz.main", *rest], *args, env=env, **kwargs)
        return _orig_run(argv, *args, **kwargs)
    boltz_module.subprocess = SimpleNamespace(
        run=_run_boltz,
        TimeoutExpired=subprocess.TimeoutExpired,
        CalledProcessError=subprocess.CalledProcessError,
        PIPE=subprocess.PIPE,
        STDOUT=subprocess.STDOUT,
    )

[config] = json.loads(${JSON.stringify(frozenText)})
config["parameter"]["properties"]["use_msa_server"]["default"] = False
tool = Boltz2DockingTool(tool_config=config)
server = Server("ToolUniverse Boltz2")
serial = asyncio.Lock()

@server.list_tools()
async def list_tools():
    return [types.Tool(name=config["name"], description=config["description"], inputSchema=config["parameter"])]

def invoke(arguments):
    with contextlib.redirect_stdout(sys.stderr):
        return tool.run(arguments)

@server.call_tool()
async def call_tool(name, arguments):
    if name != config["name"] or not isinstance(arguments, dict):
        raise ValueError("Unknown ToolUniverse Boltz2 tool or invalid arguments")
    async with serial:
        return await asyncio.to_thread(invoke, {"use_msa_server": False, **arguments})

async def run():
    async with stdio_server() as (reader, writer):
        await server.run(reader, writer, server.create_initialization_options())

asyncio.run(run())`
}
