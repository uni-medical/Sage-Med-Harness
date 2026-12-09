export const toolUniverseExpert = {
  id: 'expert',
  serverName: 'tooluniverse-expert',
  tools: ['consult_human_expert'],
  module: 'tooluniverse.remote.expert_feedback.human_expert_mcp_tools',
  moduleSha256: 'ff4e8948ab8c86b771b58ca85886fa2427b3f245421a7c766593ceda5e614064',
  requirements: ['flask==3.1.3', 'mcp==1.30.0', 'werkzeug==3.1.9'],
  portEnvironment: 'TOOLUNIVERSE_EXPERT_PORT',
  toolCallTimeoutMs: 3_660_000,
} as const

export function validToolUniverseExpertPort(value: string | undefined): boolean {
  const port = value?.trim() ?? ''
  return /^[1-9][0-9]{0,4}$/.test(port) && Number(port) <= 65535
}

export const toolUniverseExpertProgram = String.raw`import asyncio
from contextlib import redirect_stdout
from hashlib import sha256
import importlib
from importlib import metadata
import json
import logging
import os
from pathlib import Path
import re
import sys
from threading import Thread

from anyio.to_thread import run_sync
from mcp import types
from mcp.server import Server
from mcp.server.stdio import stdio_server
from werkzeug.serving import make_server
from werkzeug.wrappers import Response

requirements = json.loads(${JSON.stringify(JSON.stringify(toolUniverseExpert.requirements))})
for requirement in requirements:
    package, version = requirement.split("==")
    if metadata.version(package) != version:
        raise RuntimeError("Unexpected " + package + " version in the ToolUniverse expert provider")
dist = metadata.distribution("tooluniverse")
module_name = "${toolUniverseExpert.module}"
source = Path(dist.locate_file(module_name.replace(".", "/") + ".py"))
if (dist.version != "1.5.1" or source.resolve(strict=True) != source or not source.is_file()
        or sha256(source.read_bytes()).hexdigest() != "${toolUniverseExpert.moduleSha256}"):
    raise RuntimeError("The installed ToolUniverse expert module differs from the reviewed release")
with redirect_stdout(sys.stderr):
    module = importlib.import_module(module_name)
    from tooluniverse.mcp_tool_registry import get_mcp_tool_registry

name = "${toolUniverseExpert.tools[0]}"
definition = get_mcp_tool_registry()[name]
if Path(module.__file__).resolve(strict=True) != source or definition["class"].__module__ != module.__name__:
    raise RuntimeError("Unexpected ToolUniverse human expert tool implementation")
implementation = definition["class"]()
server = Server("ToolUniverse human expert consultation")
console = None


def start_console(port):
    host = "127.0.0.1"
    authority = f"{host}:{port}"
    origin = "http://" + authority
    # Both reviewed upstream Flask apps share the same in-process expert queue.
    os.environ["EXPERT_FEEDBACK_API_HOST"] = host
    os.environ["EXPERT_FEEDBACK_API_PORT"] = str(port)
    api = module.create_http_api_server()
    web = module.create_web_app()

    def application(environ, start_response):
        request_origin = environ.get("HTTP_ORIGIN")
        if environ.get("HTTP_HOST") != authority or (request_origin and request_origin != origin):
            return Response("Expected the configured local expert console origin", status=403)(environ, start_response)
        path = environ.get("PATH_INFO", "")
        app = api if path == "/health" or path.startswith("/api/") else web

        def secure_headers(status, headers, exc_info=None):
            headers.append(("Cache-Control", "no-store"))
            headers.append(("Content-Security-Policy",
                "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; "
                "connect-src 'self'; form-action 'self'; frame-ancestors 'none'"))
            return start_response(status, headers, exc_info)

        return app(environ, secure_headers)
    logging.getLogger("werkzeug").setLevel(logging.WARNING)
    http = make_server(host, port, application, threaded=True)
    Thread(target=http.serve_forever, daemon=True).start()
    return http


@server.list_tools()
async def list_tools():
    return [types.Tool(name=name, description=definition["description"], inputSchema=definition["parameter_schema"])]


@server.call_tool()
async def call_tool(tool, arguments):
    global console
    if tool != name:
        raise ValueError("Unknown reviewed ToolUniverse tool")
    port = os.environ.get("${toolUniverseExpert.portEnvironment}", "").strip()
    if not re.fullmatch(r"[1-9][0-9]{0,4}", port) or int(port) > 65535:
        return {"status": "error", "error": "Set TOOLUNIVERSE_EXPERT_PORT to an unused local TCP port from 1 to 65535."}
    if console is None:
        try:
            console = start_console(int(port))
        except (OSError, SystemExit):
            return {"status": "error", "error": "Could not start the expert console on the configured loopback port."}
    result = await run_sync(implementation.run, arguments, abandon_on_cancel=True)
    return json.loads(json.dumps(result, allow_nan=False))


async def run():
    async with stdio_server() as (reader, writer):
        try:
            # The SDK captured the protocol stdout before upstream logging begins.
            with redirect_stdout(sys.stderr):
                await server.run(reader, writer, server.create_initialization_options())
        finally:
            if console is not None:
                console.shutdown()
                console.server_close()


asyncio.run(run())`
