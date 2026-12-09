// LOCKED: false
import { parseMcpToolDescriptors, type McpProbeResult } from './mcp.js'
import { run } from '../../shared/process.js'

type Transport = 'sse' | 'streamable-http'
interface HttpCliIdentity {
  providerKind?: string
  packageName?: string
  version?: string
  entrypoint?: string
  integrity?: string
  repository?: string
  revision?: string | undefined
}

// 数据：已审固定制品或固定Git来源；算法：只识别七个直接启动HTTP服务的控制台，不将普通CLI当作服务。
export function reviewedPythonHttpCli(identity: HttpCliIdentity): Transport | undefined {
  if (identity.providerKind === 'pypi-cli') {
    if (identity.packageName === 'biothings-mcp' && identity.version === '0.1.6' && identity.entrypoint === 'sse'
      && identity.integrity === 'sha256:3714ce79d19f70dfefcf0ef4cd71ffd04fc60ca54d99aac45af78564b6b8e807') return 'sse'
    if (identity.packageName === 'gget-mcp' && identity.version === '0.3.1'
      && identity.integrity === 'sha256:a7a4e28df2614d9e59940a269b36de9f4972a6c011c6b90090189219c6ff63bb') {
      if (identity.entrypoint === 'server') return 'streamable-http'
      if (identity.entrypoint === 'sse') return 'sse'
    }
    if (identity.packageName === 'opengenes-mcp' && identity.version === '0.2.0'
      && identity.integrity === 'sha256:65ddc7ad501c12e1b5779b8bf62e04d2a95fc226fe16f8fea3ca2cd524858837') {
      if (identity.entrypoint === 'opengenes-mcp-run') return 'streamable-http'
      if (identity.entrypoint === 'opengenes-mcp-sse') return 'sse'
    }
    return undefined
  }
  if (identity.providerKind !== 'github-pypi') return undefined
  if (identity.repository?.toLowerCase() === 'https://github.com/dbcls/togomcp'
    && identity.revision === '29ec6f8c0101259dd58047cd473f1d3674f81142'
    && identity.packageName === 'togo-mcp' && identity.version === '2.20.0' && identity.entrypoint === 'togo-mcp-server') return 'streamable-http'
  if (identity.repository?.toLowerCase() === 'https://github.com/pascalwhoop/medical-mcps'
    && identity.revision === '227d13e450e91c38ad225e28229a23b1a15642b3'
    && identity.packageName === 'medical-mcps' && identity.version === '0.1.27' && identity.entrypoint === 'medical-mcps') return 'streamable-http'
  if (identity.repository?.toLowerCase() === 'https://github.com/longevity-genie/biothings-mcp'
    && identity.revision === 'bbfb870f55ee18482200db8492915e59d70f5fe6'
    && identity.packageName === 'biothings-mcp' && identity.version === '0.1.6' && identity.entrypoint === 'sse') return 'sse'
  if (identity.repository?.toLowerCase() === 'https://github.com/longevity-genie/gget-mcp'
    && identity.revision === 'f3c63125e29954c20b3a81d1d5df70405ddf5896'
    && identity.packageName === 'gget-mcp' && identity.version === '0.3.1') {
    if (identity.entrypoint === 'sse') return 'sse'
    if (identity.entrypoint === 'server') return 'streamable-http'
  }
  if (identity.repository?.toLowerCase() === 'https://github.com/longevity-genie/opengenes-mcp'
    && identity.revision === '02accbdc443200ba1cd755cbb165f57ef5ff5b6d'
    && identity.packageName === 'opengenes-mcp' && identity.version === '0.2.0') {
    if (identity.entrypoint === 'opengenes-mcp-run') return 'streamable-http'
    if (identity.entrypoint === 'opengenes-mcp-sse') return 'sse'
  }
  return undefined
}

// 数据：固定Medical MCPs原路由；算法：只给该控制台选用原unified端点，其他已审服务保留默认端点。
export function reviewedPythonHttpCliPath(identity: HttpCliIdentity): '/tools/unified/mcp' | undefined {
  return reviewedPythonHttpCli(identity) === 'streamable-http'
    && identity.providerKind === 'github-pypi' && identity.packageName === 'medical-mcps'
    && identity.repository?.toLowerCase() === 'https://github.com/pascalwhoop/medical-mcps'
    ? '/tools/unified/mcp' : undefined
}

// 数据：已审PyPI控制台和托管解释器；算法：加载同一分发的原入口，显式-B避免业务生成pyc破坏已核对的Provider文件树。
export function pythonHttpCliLaunch(python: string, identity: HttpCliIdentity): { command: string; args: string[] } | undefined {
  if (identity.providerKind !== 'pypi-cli' || reviewedPythonHttpCli(identity) === undefined) return undefined
  // All selected names are literal, reviewed ASCII names; keep the launcher a
  // single line without double quotes for the existing Windows shim contract.
  const code = `import sys; from importlib.metadata import distribution; sys.argv=['${identity.entrypoint}',*sys.argv[1:]]; entries=[e for e in distribution('${identity.packageName}').entry_points if e.group=='console_scripts' and e.name=='${identity.entrypoint}']; assert len(entries)==1; sys.exit(entries[0].load()())`
  return { command: python, args: ['-I', '-B', '-c', code] }
}

// 数据：原控制台及同一venv内的MCP SDK；算法：临时回环端口启动原程序，真实握手/发现，退出时回收自有子进程。
export const PYTHON_HTTP_CLI_PROBE = String.raw`
import asyncio, json, os, socket, sys
from mcp import ClientSession
from mcp.client.sse import sse_client
from mcp.client import streamable_http

class my_logger:
    @staticmethod
    def record(event, **fields):
        print(json.dumps({"component": "python-http-cli-probe", "event": event, **fields}), file=sys.stderr, flush=True)

async def main():
    spec = json.loads(sys.argv[1])
    assert spec["transport"] in ("sse", "streamable-http")
    assert spec.get("path") is None or (spec["path"] == "/tools/unified/mcp" and spec["transport"] == "streamable-http")
    assert isinstance(spec["argv"], list) and spec["argv"] and all(isinstance(a, str) and a for a in spec["argv"])
    with socket.socket() as reserved:
        reserved.bind(("127.0.0.1", 0))
        port = reserved.getsockname()[1]
    env = {**os.environ, "MCP_HOST": "127.0.0.1", "MCP_PORT": str(port)}
    proc = await asyncio.create_subprocess_exec(*spec["argv"], env=env,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
    output = bytearray()
    async def drain(stream):
        while True:
            chunk = await stream.read(65536)
            if not chunk:
                return
            if len(output) + len(chunk) > 4 * 1024 * 1024:
                if proc.returncode is None:
                    proc.kill()
                raise RuntimeError("HTTP CLI startup output exceeded 4 MiB")
            output.extend(chunk)
    readers = [asyncio.create_task(drain(proc.stdout)), asyncio.create_task(drain(proc.stderr))]
    my_logger.record("started", pid=proc.pid, port=port, transport=spec["transport"])
    try:
        for attempt in range(1000):
            if proc.returncode is not None:
                raise RuntimeError("HTTP CLI exited before MCP connection: " + output.decode(errors="replace")[-12000:])
            try:
                _, writer = await asyncio.open_connection("127.0.0.1", port)
                writer.close()
                await writer.wait_closed()
                break
            except (ConnectionRefusedError, OSError):
                await asyncio.sleep(0.1)
        else:
            raise RuntimeError("HTTP CLI did not listen on its configured loopback port")
        url = "http://127.0.0.1:" + str(port) + spec.get("path", "/sse" if spec["transport"] == "sse" else "/mcp")
        # SDK 1 and SDK 2 publish these two public spellings of the HTTP client.
        client = sse_client if spec["transport"] == "sse" else (
            streamable_http.streamablehttp_client if hasattr(streamable_http, "streamablehttp_client") else streamable_http.streamable_http_client)
        async with client(url) as streams:
            async with ClientSession(streams[0], streams[1]) as session:
                initialized = await session.initialize()
                listed = await session.list_tools()
                assert proc.returncode is None, "HTTP CLI exited during MCP initialization"
                result = {"protocolVersion": initialized.model_dump(mode="json", by_alias=True)["protocolVersion"],
                    "toolDescriptors": [tool.model_dump(mode="json", by_alias=True, exclude_none=True) for tool in listed.tools]}
                assert result["toolDescriptors"], "HTTP CLI exposed no tools"
                my_logger.record("discovered", tools=len(result["toolDescriptors"]))
        return result
    finally:
        if proc.returncode is None:
            proc.terminate()
            try:
                await asyncio.wait_for(proc.wait(), timeout=3)
            except asyncio.TimeoutError:
                proc.kill()
                await proc.wait()
        await asyncio.gather(*readers)
        my_logger.record("stopped", pid=proc.pid, returncode=proc.returncode)

if __name__ == "__main__":
    print(json.dumps(asyncio.run(asyncio.wait_for(main(), timeout=110))))
`

// 数据：原启动argv和受限运行环境；算法：由既有进程执行器约束超时与进程组，并校验真实SDK返回的工具集合。
export async function probePythonHttpCli(python: string, argv: readonly string[], transport: Transport,
  options: { cwd: string; env: NodeJS.ProcessEnv; runner?: typeof run; path?: '/tools/unified/mcp' | undefined }): Promise<McpProbeResult> {
  if (options.path !== undefined && (options.path !== '/tools/unified/mcp' || transport !== 'streamable-http')) throw new Error('HTTP CLI probe endpoint is not reviewed for this transport')
  const checked = await (options.runner ?? run)([python, '-I', '-B', '-c', PYTHON_HTTP_CLI_PROBE, JSON.stringify({ argv, transport, ...(options.path === undefined ? {} : { path: options.path }) })],
    { cwd: options.cwd, env: options.env, timeoutMs: 120_000 })
  if (checked.exitCode !== 0) throw new Error(`Python HTTP CLI MCP startup failed: ${checked.stderr.trim() || checked.stdout.trim()}`)
  const raw: unknown = JSON.parse(checked.stdout)
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Python HTTP CLI MCP probe returned no object')
  const result = raw as { protocolVersion?: unknown; toolDescriptors?: unknown }
  if (typeof result.protocolVersion !== 'string' || result.protocolVersion.trim() === '') throw new Error('Python HTTP CLI MCP probe returned no protocol version')
  const toolDescriptors = parseMcpToolDescriptors(result.toolDescriptors)
  return { protocolVersion: result.protocolVersion, tools: toolDescriptors.map(tool => tool.name), toolDescriptors }
}
