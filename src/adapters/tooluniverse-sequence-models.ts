export const toolUniverseBorzoiIntervaltreeSource = {
  revision: 'f58692843de137c4294b54ef992508eac26552f9',
  filename: 'intervaltree-3.1.0.tar.gz',
  url: 'https://files.pythonhosted.org/packages/50/fb/396d568039d21344639db96d940d40eb62befe704ef849b27949ded5c3bb/intervaltree-3.1.0.tar.gz',
  integrity: 'sha256:902b1b88936918f9b2a19e0e5eb7ccb430ae45cde4f39ea4b36932920d33952d',
  bytes: 32861,
} as const

export const toolUniverseSequenceModels = [
  {
    id: 'enformer',
    serverName: 'tooluniverse-enformer',
    toolCallTimeoutMs: 300_000,
    tools: ['run_enformer_predict', 'run_enformer_variant_effect'],
    module: 'tooluniverse.remote.enformer.enformer_tool',
    moduleSha256: '9acfe42fbba6708bda6bcc5918a56fd8d78ebaf76c539a1b20790cde53310ef4',
    environment: 'ENFORMER_MODEL_DIR',
    directories: { ENFORMER_MODEL_DIR: 'containing the Enformer config.json and weights' },
    optionalEnvRefs: [],
    requirements: ['enformer-pytorch==0.8.12', 'mcp==1.30.0', 'safetensors==0.8.0', 'torch==2.15.0', 'transformers==4.56.2'],
    transformers: '4.56.2',
    engine: {
      name: 'enformer-pytorch',
      version: '0.8.12',
      module: 'enformer_pytorch/modeling_enformer.py',
      moduleSha256: 'a64eb976f809167adef51cfe90e032e9d0d99be9695a34732de9504034b3ab3c',
      wheel: {
        revision: '29cd2529f31cc41456da7511e720d730f0bdd19d',
        filename: 'enformer_pytorch-0.8.12-py3-none-any.whl',
        url: 'https://files.pythonhosted.org/packages/df/b3/a1591eeeb2d09845ad28e313d6fd04c73437333b5b71a9b49e96465eea97/enformer_pytorch-0.8.12-py3-none-any.whl',
        integrity: 'sha256:6d939dc58ca301b546c2036f053e8f047edd4a75fb4053ea9645c92cc445aea1',
        bytes: 101713,
      },
    },
  },
  {
    id: 'borzoi',
    serverName: 'tooluniverse-borzoi',
    toolCallTimeoutMs: 300_000,
    tools: ['run_borzoi_predict', 'run_borzoi_variant_effect'],
    module: 'tooluniverse.remote.borzoi.borzoi_tool',
    moduleSha256: '3c52aa59c24d3553639a0bcbea9c608dacd38a82c6646a8cf5da513ba18ddae5',
    environment: 'BORZOI_MODEL_DIR',
    directories: { BORZOI_MODEL_DIR: 'containing the Borzoi config.json and weights' },
    optionalEnvRefs: [],
    requirements: ['borzoi-pytorch==0.5.1', 'intervaltree==3.1.0', 'mcp==1.30.0', 'safetensors==0.8.0', 'torch==2.15.0', 'transformers==4.57.6'],
    transformers: '4.57.6',
    engine: {
      name: 'borzoi-pytorch',
      version: '0.5.1',
      module: 'borzoi_pytorch/pytorch_borzoi_model.py',
      moduleSha256: '7bda38f8f3380f2bc793632b9d57983fd287ac5c06dfec552de6fc162ab52b20',
      wheel: {
        revision: '8a05eb15dd56871806771b2870c98a0c1dd9e0c8',
        filename: 'borzoi_pytorch-0.5.1-py3-none-any.whl',
        url: 'https://files.pythonhosted.org/packages/80/52/6837712ffb2eabdd3121e151228adb15291488d2b10b9943b9808aca766f/borzoi_pytorch-0.5.1-py3-none-any.whl',
        integrity: 'sha256:a7ed251e013e1eed320a3998ddb6484e7aab7fdf81d52755ad880ae7da0f26fa',
        bytes: 201720,
      },
    },
  },
]

export function toolUniverseSequenceModelProgram(cpuTorch: { readonly version: string; readonly revision: string }) {
  const registry = Object.fromEntries(toolUniverseSequenceModels.map(route => [route.id, {
    tools: route.tools, module: route.module, moduleSha256: route.moduleSha256, environment: route.environment,
    transformers: route.transformers, engine: {
      name: route.engine.name, version: route.engine.version,
      module: route.engine.module, moduleSha256: route.engine.moduleSha256,
    },
  }]))
  return String.raw`import asyncio
import contextlib
import hashlib
import importlib
from importlib import metadata
import json
import os
from pathlib import Path
import sys
from types import SimpleNamespace

from mcp import types
from mcp.server import Server
from mcp.server.stdio import stdio_server

service = sys.argv[1]
route = json.loads(${JSON.stringify(JSON.stringify(registry))})[service]
directory = Path(os.environ.get(route["environment"], "").strip())
if not directory.is_absolute() or not directory.is_dir():
    raise RuntimeError("Set " + route["environment"] + " to an existing absolute directory")
directory = directory.resolve(strict=True)

def regular_file(path):
    if path.resolve(strict=True) != path or not path.is_file():
        raise RuntimeError("Expected a regular file: " + path.name)
    return path

regular_file(directory / "config.json")
safe_weights = directory / "model.safetensors"
use_safetensors = safe_weights.exists() or safe_weights.is_symlink()
regular_file(safe_weights if use_safetensors else directory / "pytorch_model.bin")
os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["TRANSFORMERS_OFFLINE"] = "1"
os.environ["TORCH_FORCE_WEIGHTS_ONLY_LOAD"] = "1"

def reviewed_file(distribution, relative, expected):
    path = regular_file(Path(distribution.locate_file(relative)))
    with path.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != expected:
            raise RuntimeError("ToolUniverse sequence model source differs from the reviewed release")
    return path

package = metadata.distribution("tooluniverse")
engine = metadata.distribution(route["engine"]["name"])
if (
    package.version != "1.5.1"
    or engine.version != route["engine"]["version"]
    or metadata.version("transformers") != route["transformers"]
):
    raise RuntimeError("Expected the reviewed sequence-model dependencies")
module_path = reviewed_file(package, route["module"].replace(".", "/") + ".py", route["moduleSha256"])
engine_path = reviewed_file(engine, route["engine"]["module"], route["engine"]["moduleSha256"])

with contextlib.redirect_stdout(sys.stderr):
    import torch
    if torch.__version__ != "${cpuTorch.version}" or torch.version.git_version != "${cpuTorch.revision}" or torch.version.cuda is not None:
        raise RuntimeError("Expected the reviewed CPU-only PyTorch release")
    module = importlib.import_module(route["module"])
    engine_module = importlib.import_module(route["engine"]["module"].removesuffix(".py").replace("/", "."))
    from tooluniverse.mcp_tool_registry import get_mcp_tool_registry
    registry = get_mcp_tool_registry()
    definitions = {name: registry[name] for name in route["tools"]}
    implementations = {name: definition["class"]() for name, definition in definitions.items()}

if Path(module.__file__).resolve() != module_path or Path(engine_module.__file__).resolve() != engine_path:
    raise RuntimeError("Unexpected reviewed ToolUniverse sequence-model import")
if any(type(instance).__module__ != module.__name__ for instance in implementations.values()):
    raise RuntimeError("Unexpected reviewed ToolUniverse sequence-model tool")

load_options = dict(local_files_only=True, use_safetensors=use_safetensors, weights_only=True)
if service == "enformer":
    def load_enformer(_reference):
        # The original Enformer reference selects the precomputed TensorFlow gamma features.
        return engine_module.Enformer.from_pretrained(directory, use_tf_gamma=True, **load_options)
    module.from_pretrained = load_enformer
else:
    def load_borzoi(_reference):
        return engine_module.Borzoi.from_pretrained(directory, **load_options)
    module.Borzoi = SimpleNamespace(from_pretrained=load_borzoi)

server = Server("ToolUniverse " + service)

@server.list_tools()
async def list_tools():
    return [
        types.Tool(name=name, description=definition["description"], inputSchema=definition["parameter_schema"])
        for name, definition in definitions.items()
    ]

@server.call_tool()
async def call_tool(name, arguments):
    if name not in implementations:
        raise ValueError("Unknown reviewed ToolUniverse sequence-model tool")
    with contextlib.redirect_stdout(sys.stderr):
        result = implementations[name].run(arguments)
    return json.loads(json.dumps(result, allow_nan=False))

async def main():
    async with stdio_server() as (reader, writer):
        await server.run(reader, writer, server.create_initialization_options())

asyncio.run(main())`
}
