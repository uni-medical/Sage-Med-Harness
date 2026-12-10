import { extname, isAbsolute } from 'node:path'

export const toolUniverseChrombpnet = {
  id: 'chrombpnet',
  serverName: 'tooluniverse-chrombpnet',
  tools: ['run_chrombpnet_predict', 'run_chrombpnet_variant_effect'] as readonly string[],
  module: 'tooluniverse.remote.chrombpnet.chrombpnet_tool',
  moduleSha256: '33d354a37e0569ae383d03225f49931ca72f2c47f41b5de5db4a74f327725a94',
  modelEnvironment: 'CHROMBPNET_MODEL_PATH',
  directories: {},
  optionalEnvRefs: [],
  requirements: ['keras==3.16.0', 'mcp==1.30.0', 'tensorflow-cpu==2.22.0'],
} as const

const chrombpnetKerasWheel = {
  revision: 'fc7249af7e57c4046aae39f0ac2edd3983ebe441',
  filename: 'keras-3.16.0-py3-none-any.whl',
  url: 'https://files.pythonhosted.org/packages/44/1b/a39e8a195097275c7afde76c67243b5db7dcd9bbafc4b7c5c94cb4fec22f/keras-3.16.0-py3-none-any.whl',
  integrity: 'sha256:f79877ec97dd8c654dd1ac35f8ed4fa28f0bd35997789ee34d16543457089f88',
  bytes: 1730660,
} as const

const chrombpnetTensorflowLinuxWheel = {
  revision: 'b3c3b32d1f3d78ea64e375cf9cd344119e5a4120',
  filename: 'tensorflow_cpu-2.22.0-cp313-cp313-manylinux_2_27_x86_64.whl',
  url: 'https://files.pythonhosted.org/packages/b7/f6/c0571a1fb010b0d1503c2c3e104880eaec1abbf9746498ad37c37e52535e/tensorflow_cpu-2.22.0-cp313-cp313-manylinux_2_27_x86_64.whl',
  integrity: 'sha256:654dc27809ec0c2e40c3e932919b273ca81e4f764e298e75ccdf7d391df2b67b',
  bytes: 294040774,
  downloadTimeoutMs: 1_500_000,
  downloadParts: 12,
} as const

const chrombpnetTensorflowWindowsWheel = {
  revision: 'b3c3b32d1f3d78ea64e375cf9cd344119e5a4120',
  filename: 'tensorflow_cpu-2.22.0-cp313-cp313-win_amd64.whl',
  url: 'https://files.pythonhosted.org/packages/2a/bb/dd3611a025898f8e2ca391d562320d0de8846718360986c890093b8b44f6/tensorflow_cpu-2.22.0-cp313-cp313-win_amd64.whl',
  integrity: 'sha256:80b00e70a05bb9f587fbaa7d874686e139f30f02373ed49e9de603e5c9ea894b',
  bytes: 375147895,
  downloadTimeoutMs: 1_500_000,
  downloadParts: 12,
} as const

export const toolUniverseChrombpnetWheels = [chrombpnetTensorflowLinuxWheel, chrombpnetKerasWheel] as const

export function toolUniverseChrombpnetWheelsFor(platform: string) {
  if (platform === 'win32-x64') return [chrombpnetTensorflowWindowsWheel, chrombpnetKerasWheel] as const
  return toolUniverseChrombpnetWheels
}

export function validToolUniverseChrombpnetModelPath(value: string | undefined): boolean {
  const path = value?.trim() ?? ''
  return isAbsolute(path) && extname(path) === '.keras' && !/[\x00-\x1f\x7f]/.test(path)
}

export const toolUniverseChrombpnetProgram = String.raw`import asyncio
import contextlib
import hashlib
import importlib
from importlib import metadata
import json
import os
from pathlib import Path
import sys

from mcp import types
from mcp.server import Server
from mcp.server.stdio import stdio_server

environment = ${JSON.stringify(toolUniverseChrombpnet.modelEnvironment)}
configured = os.environ.get(environment, "").strip()
if configured:
    model = Path(configured)
    try:
        if (
            not model.is_absolute()
            or model.suffix.lower() != ".keras"
            or model.resolve(strict=True) != model
            or not model.is_file()
        ):
            raise ValueError()
    except (OSError, RuntimeError, ValueError):
        raise RuntimeError("Set " + environment + " to an existing absolute .keras file") from None
    os.environ[environment] = str(model)

package = metadata.distribution("tooluniverse")
module_name = ${JSON.stringify(toolUniverseChrombpnet.module)}
module_path = Path(package.locate_file(module_name.replace(".", "/") + ".py"))
if (
    package.version != "1.5.1"
    or not module_path.is_file()
    or module_path.resolve(strict=True) != module_path
    or hashlib.sha256(module_path.read_bytes()).hexdigest() != "${toolUniverseChrombpnet.moduleSha256}"
):
    raise RuntimeError("ToolUniverse ChromBPNet module differs from the reviewed release")
if metadata.version("tensorflow-cpu") != "2.22.0" or metadata.version("keras") != "3.16.0":
    raise RuntimeError("Expected the reviewed ChromBPNet dependencies")

os.environ["KERAS_BACKEND"] = "tensorflow"
os.environ["CUDA_VISIBLE_DEVICES"] = "-1"
os.environ.setdefault("TF_ENABLE_ONEDNN_OPTS", "0")
os.environ.setdefault("TF_CPP_MIN_LOG_LEVEL", "2")
with contextlib.redirect_stdout(sys.stderr):
    import tensorflow as tf
    if tf.__version__ != "2.22.0" or tf.test.is_built_with_cuda():
        raise RuntimeError("Expected the reviewed CPU TensorFlow release")
    module = importlib.import_module(module_name)
    from tooluniverse.mcp_tool_registry import get_mcp_tool_registry
    registry = get_mcp_tool_registry()
    definitions = {name: registry[name] for name in ${JSON.stringify(toolUniverseChrombpnet.tools)}}
    implementations = {name: definition["class"]() for name, definition in definitions.items()}

if Path(module.__file__).resolve() != module_path or any(
    type(instance).__module__ != module_name for instance in implementations.values()
):
    raise RuntimeError("Unexpected reviewed ToolUniverse ChromBPNet import")

server = Server("ToolUniverse ChromBPNet")

@server.list_tools()
async def list_tools():
    return [
        types.Tool(name=name, description=definition["description"], inputSchema=definition["parameter_schema"])
        for name, definition in definitions.items()
    ]

@server.call_tool()
async def call_tool(name, arguments):
    if name not in implementations:
        raise ValueError("Unknown reviewed ToolUniverse ChromBPNet tool")
    with contextlib.redirect_stdout(sys.stderr):
        result = implementations[name].run(arguments)
    return json.loads(json.dumps(result, allow_nan=False))

async def main():
    async with stdio_server() as (reader, writer):
        await server.run(reader, writer, server.create_initialization_options())

asyncio.run(main())`
