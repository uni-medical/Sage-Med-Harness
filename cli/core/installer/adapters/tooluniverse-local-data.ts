import { createHash } from 'node:crypto'
import { catalogLocatorKey } from '../../catalog/catalog-locator.js'
import type { CatalogEntry } from '../../catalog/marketplace-types.js'
import type { CatalogUnitEntry } from '../../catalog/entry-index.js'
import type { InstallPlan } from '../engine/types.js'
import { toolUniverseBoltz, toolUniverseBoltzProgram } from './tooluniverse-boltz.js'
import { toolUniverseChrombpnet, toolUniverseChrombpnetProgram } from './tooluniverse-chrombpnet.js'
import { toolUniverseCompass, toolUniverseCompassProgram } from './tooluniverse-compass.js'
import { toolUniverseSequenceModelProgram, toolUniverseSequenceModels } from './tooluniverse-sequence-models.js'
import { toolUniverseCpuTorch } from './tooluniverse-cpu-torch.js'
import { toolUniverseExpert, toolUniverseExpertProgram } from './tooluniverse-expert.js'
import { cell2locationHeadlessRequirement } from './tooluniverse-scvi-runtime.js'
import { toolUniverseLdscEngineDirectory, toolUniverseLdscEngineManifestName, toolUniverseLdscEngineManifestSha256 } from './tooluniverse-ldsc-engine.js'
import { isToolUniverseRService, toolUniverseRLauncherFor, toolUniverseRRuntime, toolUniverseRServices } from './tooluniverse-r-runtime.js'

const source = {
  repository: 'https://github.com/mims-harvard/tooluniverse',
  revision: '80b9a9331bdb336319c7c69f365e892aec342691',
  version: '1.5.1',
  packageName: 'tooluniverse',
  entrypoint: 'tooluniverse-smcp-stdio',
  integrity: 'sha256:c3879d3c304616045bfbaa2557abcc60897166bfa44f907881debf68152bcc18',
} as const
const resolvedSource = 'pypi:tooluniverse@1.5.1?entrypoint=tooluniverse-smcp-stdio'

const precomputedRoutes = [
  {
    id: 'depmap',
    serverName: 'tooluniverse-depmap',
    tool: 'compute_depmap24q2_gene_correlations',
    environment: 'DEPMAP_DATA_PATH',
    directory: 'depmap_24q2',
    module: 'tooluniverse.remote.depmap_24q2.depmap_24q2_mcp_tool',
    moduleSha256: '6f58e135494420e48d268fc721d41d2564556b0a56186387d57fb3279df0b792',
    requirements: ['fastmcp==3.4.13', 'h5py==3.16.0', 'mcp==1.30.0'],
  },
  {
    id: 'transcriptformer',
    serverName: 'tooluniverse-transcriptformer',
    tool: 'run_transcriptformer_embedding_retrieval',
    environment: 'TRANSCRIPTFORMER_DATA_PATH',
    directory: 'transcriptformer_embedding/embedding_store',
    module: 'tooluniverse.remote.transcriptformer.transcriptformer_tool',
    moduleSha256: 'be882b65139243fe89549ad6db6ece00e44fcefbacd15c0fc5fbce1e2f365e4b',
    requirements: ['fastmcp==3.4.13', 'mcp==1.30.0'],
  },
]
const celltypist = {
  id: 'celltypist',
  serverName: 'tooluniverse-celltypist',
  tool: 'run_celltypist_annotate',
  module: 'tooluniverse.remote.celltypist.celltypist_tool',
  moduleSha256: '17f7a64a76a0748daeab5c3a949d31b0fc72428634bfcc3ee5eb67ec4222192a',
  requirements: ['celltypist==1.7.1', 'mcp==1.30.0', 'scanpy==1.11.5', 'scikit-learn==1.8.0'],
  directories: {
    CELLTYPIST_SAFE_MODEL_DIR: 'containing the converted CellTypist .npz model archives',
    TOOLUNIVERSE_REMOTE_DATA_ROOT: 'containing the input .h5ad files',
  },
  optionalEnvRefs: ['TOOLUNIVERSE_CELLTYPIST_MODELS'],
}

const commandRoutes = [
  {
    id: 'ldsc',
    serverName: 'tooluniverse-ldsc',
    tools: ['run_ldsc_heritability', 'run_ldsc_genetic_correlation'],
    module: 'tooluniverse.remote.ldsc.ldsc_tool',
    moduleSha256: '42c2972b27e6725a27d9dca2a3b19c0bdb944eb5c32ca541a3f7a1a5d975bb3f',
    requirements: ['bitarray==3.8.0', 'mcp==1.30.0'],
    directories: {
      LDSC_REF_DIR: 'containing the local LDSC reference panel directories',
      TOOLUNIVERSE_REMOTE_DATA_ROOT: 'containing the input summary statistics',
    },
    optionalEnvRefs: [],
  },
  {
    id: 'macs3',
    serverName: 'tooluniverse-macs3',
    tools: ['run_macs3_callpeak'],
    module: 'tooluniverse.remote.macs3.macs3_tool',
    moduleSha256: 'a3f2638e7882e63163e08ceccce5814a09f912aa077f0c1ce83d6d546b6cbc14',
    requirements: [
      'cykhash==2.0.1', 'hmmlearn==0.3.3', 'macs3==3.0.4', 'mcp==1.30.0',
      'numpy==2.5.5', 'scikit-learn==1.8.0', 'scipy==1.18.1',
    ],
    directories: { TOOLUNIVERSE_REMOTE_DATA_ROOT: 'containing the input alignment files' },
    optionalEnvRefs: [],
  },
]

const cpuRoutes = [
  {
    id: 'pinnacle',
    serverName: 'tooluniverse-pinnacle',
    tools: ['run_pinnacle_ppi_retrieval'],
    module: 'tooluniverse.remote.pinnacle.pinnacle_tool',
    moduleSha256: '671e5087970f1e7480557133e5400bafbb86b5b7c9dcbfc5c1e2201ad0357a5e',
    requirements: ['fastmcp==3.4.13', 'mcp==1.30.0', 'torch==2.15.0'],
    directories: { PINNACLE_DATA_PATH: 'containing pinnacle_embeds/ppi_embed_dict.pth' },
    optionalEnvRefs: [],
  },
  {
    id: 'tangram',
    serverName: 'tooluniverse-tangram',
    tools: ['run_tangram_deconvolution'],
    module: 'tooluniverse.remote.tangram.tangram_tool',
    moduleSha256: '06770a87fef9ca0b9f89bb0fefa929965b34301702bae77e765bd6f244c067b9',
    requirements: ['mcp==1.30.0', 'scanpy==1.11.5', 'tangram-sc==1.0.4', 'torch==2.15.0'],
    directories: { TOOLUNIVERSE_REMOTE_DATA_ROOT: 'containing the single-cell and spatial .h5ad inputs' },
    optionalEnvRefs: [],
  },
]

const scviRequirements = ['docrep==0.3.2', 'mcp==1.30.0', 'scanpy==1.11.5', 'scvi-tools==1.5.3', 'torch==2.15.0']
const scviRoutes = [
  {
    id: 'scanvi',
    serverName: 'tooluniverse-scanvi',
    tools: ['run_scanvi_annotate'],
    module: 'tooluniverse.remote.scanvi.scanvi_tool',
    moduleSha256: 'f4b65ea03c1f81b5ecf467ce5ed2be26abd1b56cb0b0ed10f3b42925b27ce75d',
    requirements: [...scviRequirements, 'pyro-ppl==1.9.2'].sort(),
    directories: { TOOLUNIVERSE_REMOTE_DATA_ROOT: 'containing the partially labelled .h5ad input' },
    optionalEnvRefs: [],
  },
  {
    id: 'cell2location',
    serverName: 'tooluniverse-cell2location',
    tools: ['run_cell2location_deconvolution'],
    module: 'tooluniverse.remote.cell2location.cell2location_tool',
    moduleSha256: '064fc864fdce30e452287228fc24cae8d0f612bf4dce91bbd90b0a453c45a49c',
    requirements: [...scviRequirements, 'cell2location==0.1.5', 'pyro-ppl==1.9.1'].sort(),
    directories: { TOOLUNIVERSE_REMOTE_DATA_ROOT: 'containing the labelled reference and spatial .h5ad inputs' },
    optionalEnvRefs: [],
  },
]

const miloRoute = {
  id: 'milo',
  serverName: 'tooluniverse-milo',
  toolCallTimeoutMs: 300_000,
  tools: ['run_milo_differential_abundance'],
  module: 'tooluniverse.remote.milo.milo_tool',
  moduleSha256: '4f101d15ef3e2cba9a688b0f4465471959970998ea0e11de79d2e43c08927d99',
  requirements: ['blitzgsea==1.3.54', 'mcp==1.30.0', 'pertpy==1.5.2', 'pydeseq2==0.7.0', 'scanpy==1.13.0'],
  directories: { TOOLUNIVERSE_REMOTE_DATA_ROOT: 'containing the Milo input .h5ad files' },
  optionalEnvRefs: [],
} as const

const monocle3Route = {
  id: 'monocle3',
  serverName: 'tooluniverse-monocle3',
  tools: ['run_monocle3_pseudotime'],
  module: 'tooluniverse.remote.monocle3.monocle3_tool',
  moduleSha256: '251c5935e30947c5fe93776e8e6c78f7c337220cdf96ad1c36592840d5b6a9be',
  requirements: ['mcp==1.30.0', 'scanpy==1.11.5'],
  directories: { TOOLUNIVERSE_REMOTE_DATA_ROOT: 'containing the raw counts trajectory input .h5ad files' },
  optionalEnvRefs: [],
} as const

const rRoutes = [
  {
    id: 'singler',
    serverName: 'tooluniverse-singler',
    tools: ['run_singler_annotate'],
    module: 'tooluniverse.remote.singler.singler_tool',
    moduleSha256: '4febdefad766db4e7b4ab6f5146c9a07f805cf37ab802f7c57f4d68d9721efc3',
    requirements: ['mcp==1.30.0', 'scanpy==1.11.5'],
    directories: { TOOLUNIVERSE_REMOTE_DATA_ROOT: 'containing the query and optional reference .h5ad files' },
    optionalEnvRefs: [],
  },
  {
    id: 'slingshot',
    serverName: 'tooluniverse-slingshot',
    tools: ['run_slingshot_trajectory'],
    module: 'tooluniverse.remote.slingshot.slingshot_tool',
    moduleSha256: '2df552e4eb3013a79ccb51b1eb1d595e50af0b7c405c60336e57e7879acc826e',
    requirements: ['mcp==1.30.0', 'scanpy==1.11.5'],
    directories: { TOOLUNIVERSE_REMOTE_DATA_ROOT: 'containing the trajectory input .h5ad files' },
    optionalEnvRefs: [],
  },
] as const

export const TOOLUNIVERSE_DATA_ROUTES = [
  ...precomputedRoutes.map(route => ({
    ...route,
    tools: [route.tool],
    directories: { [route.environment]: 'containing ' + route.directory },
    optionalEnvRefs: [],
  })),
  { ...celltypist, tools: [celltypist.tool] },
  ...commandRoutes,
  ...cpuRoutes,
  toolUniverseChrombpnet,
  toolUniverseBoltz,
  toolUniverseCompass,
  ...toolUniverseSequenceModels,
  ...scviRoutes,
  { ...toolUniverseExpert, tools: [...toolUniverseExpert.tools] as string[],
    requirements: [...toolUniverseExpert.requirements], directories: {}, optionalEnvRefs: [] },
  ...[...rRoutes, monocle3Route, miloRoute].map(route => ({ ...route, tools: [...route.tools] as string[], requirements: [...route.requirements] })),
].map(route => {
  const requiredEnvRefs = route.id === toolUniverseExpert.id ? [toolUniverseExpert.portEnvironment]
    : route.id === toolUniverseChrombpnet.id ? [toolUniverseChrombpnet.modelEnvironment] : Object.keys(route.directories).sort()
  const optionalEnvRefs: readonly string[] = route.optionalEnvRefs
  return {
    ...route,
    ...source,
    target: 'github:mims-harvard/tooluniverse?mcp=mcp-' + route.id,
    specifier: resolvedSource + '&serverName=' + route.serverName,
    resolvedSource,
    requiredEnvRefs,
    optionalEnvRefs,
    envRefs: [...requiredEnvRefs, ...optionalEnvRefs].sort(),
  }
})

export function toolUniverseDataRoute(locator: string | undefined) {
  if (locator === undefined) return undefined
  const target = catalogLocatorKey(locator)
  return TOOLUNIVERSE_DATA_ROUTES.find(route => target === route.target || target === route.target + '#' + route.revision)
}

export function isToolUniverseDataEntry(entry: CatalogUnitEntry): boolean {
  const route = toolUniverseDataRoute(entry.install?.source)
  return route !== undefined && entry.type === 'mcp' && entry.provider === 'mcp:mims-harvard/tooluniverse'
    && entry.source.repository.toLowerCase() === route.repository && entry.source.revision === route.revision && entry.sourceName !== undefined && route.tools.includes(entry.sourceName)
}

export function reviewedToolUniverseDataDistribution(entry: CatalogEntry | undefined) {
  if (entry?.type !== 'mcp' || entry.providerRef !== 'mcp:mims-harvard/tooluniverse') return undefined
  const route = toolUniverseDataRoute(entry.id)
  if (route === undefined || entry.source.repository.toLowerCase() !== route.repository || entry.source.revision !== route.revision
    || entry.install.specifier !== route.specifier || entry.install.serverName !== route.serverName
    || entry.install.integrities?.['linux-x64'] !== route.integrity || (entry.install.args?.length ?? 0) !== 0
    || JSON.stringify(entry.install.pythonRequirements) !== JSON.stringify(route.requirements)
    || JSON.stringify(entry.install.envRefs ?? []) !== JSON.stringify(route.envRefs)
    || JSON.stringify(entry.install.requiredEnvRefs ?? []) !== JSON.stringify(route.requiredEnvRefs)) return undefined
  return route
}

export function reviewedToolUniverseDataPlan(plan: InstallPlan) {
  const route = toolUniverseDataRoute(plan.requestedSource)
  const d = plan.details
  if (route === undefined || plan.type !== 'mcp' || plan.revision !== route.revision || plan.resolvedSource !== route.resolvedSource
    || d.providerKind !== 'pypi' || d.transport !== 'stdio' || d.packageName !== route.packageName || d.version !== route.version
    || d.entrypoint !== route.entrypoint || d.integrity !== route.integrity || d.serverName !== route.serverName
    || d.args?.length !== 0 || d.selectionAdapter !== undefined || d.runtimeDirectory !== undefined
    || (d.expectedTool !== undefined && !route.tools.includes(d.expectedTool))
    || JSON.stringify(d.pythonRequirements) !== JSON.stringify(route.requirements)
    || JSON.stringify(d.envRefs ?? []) !== JSON.stringify(route.envRefs)
    || JSON.stringify(d.requiredEnvRefs ?? []) !== JSON.stringify(route.requiredEnvRefs)) return undefined
  return route
}

const runtimeRoutes = Object.fromEntries(precomputedRoutes.map(route => [route.id, {
  directory: route.directory, environment: route.environment, module: route.module, moduleSha256: route.moduleSha256,
}]))

export const toolUniverseDataProgram = String.raw`import builtins
import contextlib
import functools
import hashlib
import importlib.metadata
import json
import os
from pathlib import Path
import sys

route = json.loads(${JSON.stringify(JSON.stringify(runtimeRoutes))})[sys.argv[1]]
environment = route["environment"]
data = Path(os.environ.get(environment, "").strip())
if not data.is_absolute():
    raise RuntimeError("Set " + environment + " to an absolute directory containing the dataset")
try:
    data = data.resolve(strict=True)
    dataset = data / route["directory"]
    if dataset.resolve(strict=True) != dataset or not dataset.is_dir():
        raise ValueError()
except (OSError, ValueError, RuntimeError):
    raise RuntimeError("Expected a real " + route["directory"] + " directory under " + environment) from None
os.environ[environment] = str(data)

package = importlib.metadata.distribution("tooluniverse")
module_path = Path(package.locate_file(route["module"].replace(".", "/") + ".py"))
if package.version != "${source.version}" or module_path.is_symlink() or not module_path.is_file():
    raise RuntimeError("Unexpected ToolUniverse data service module")
if hashlib.sha256(module_path.read_bytes()).hexdigest() != route["moduleSha256"]:
    raise RuntimeError("ToolUniverse data service module differs from the reviewed release")

with contextlib.redirect_stdout(sys.stderr):
    module = importlib.import_module(route["module"])
if Path(module.__file__).resolve() != module_path.resolve():
    raise RuntimeError("ToolUniverse data service import differs from the verified module")

def checked_read(reader, filename, *args, **kwargs):
    path = Path(filename)
    if not path.is_relative_to(dataset) or path.resolve() != path or not path.is_file():
        raise ValueError("Expected a regular file inside the configured ToolUniverse dataset")
    return reader(path, *args, **kwargs)

class DatasetReader:
    def __init__(self, dependency, read_method):
        self.dependency = dependency
        self.read_method = read_method

    def __getattr__(self, name):
        method = getattr(self.dependency, name)
        return functools.partial(checked_read, method) if name == self.read_method else method

module.np = DatasetReader(module.np, "load")
if sys.argv[1] == "depmap":
    module.h5py = DatasetReader(module.h5py, "File")
    module.open = functools.partial(checked_read, builtins.open)
else:
    module.gzip = DatasetReader(module.gzip, "open")

def log(*args, **kwargs):
    kwargs.setdefault("file", sys.stderr)
    builtins.print(*args, **kwargs)

module.print = log
module.server.run(transport="stdio")`

export const toolUniverseCelltypistProgram = String.raw`import asyncio
import contextlib
import hashlib
import importlib.metadata
import json
import os
from pathlib import Path
import sys
import tempfile

from mcp import types
from mcp.server import Server
from mcp.server.stdio import stdio_server

for environment in ${JSON.stringify(Object.keys(celltypist.directories).sort())}:
    directory = Path(os.environ.get(environment, "").strip())
    if not directory.is_absolute() or not directory.is_dir():
        raise RuntimeError("Set " + environment + " to an existing absolute directory")
    os.environ[environment] = str(directory.resolve(strict=True))

package = importlib.metadata.distribution("tooluniverse")
module_name = "${celltypist.module}"
module_path = Path(package.locate_file(module_name.replace(".", "/") + ".py"))
if package.version != "${source.version}" or module_path.is_symlink() or not module_path.is_file():
    raise RuntimeError("Unexpected ToolUniverse CellTypist service module")
if hashlib.sha256(module_path.read_bytes()).hexdigest() != "${celltypist.moduleSha256}":
    raise RuntimeError("ToolUniverse CellTypist module differs from the reviewed release")

tool_name = "${celltypist.tool}"
with tempfile.TemporaryDirectory(prefix="sagemed-celltypist-") as cache:
    for variable in ("CELLTYPIST_FOLDER", "MPLCONFIGDIR", "NUMBA_CACHE_DIR", "TOOLUNIVERSE_CACHE_DIR"):
        location = Path(cache) / variable.lower()
        location.mkdir()
        os.environ[variable] = str(location)

    with contextlib.redirect_stdout(sys.stderr):
        module = importlib.import_module(module_name)
        from tooluniverse.mcp_tool_registry import get_mcp_tool_registry
        definition = get_mcp_tool_registry()[tool_name]
        service = definition["class"]()
    if Path(module.__file__).resolve() != module_path.resolve() or type(service).__module__ != module_name:
        raise RuntimeError("ToolUniverse CellTypist import differs from the reviewed module")
    server = Server("ToolUniverse CellTypist")

    @server.list_tools()
    async def list_tools():
        return [types.Tool(name=tool_name, description=definition["description"], inputSchema=definition["parameter_schema"])]

    @server.call_tool()
    async def call_tool(name, arguments):
        if name != tool_name:
            raise ValueError("Unknown ToolUniverse CellTypist tool")
        with contextlib.redirect_stdout(sys.stderr):
            result = service.run(arguments)
        return json.loads(json.dumps(result, allow_nan=False))

    async def run():
        async with stdio_server() as (reader, writer):
            await server.run(reader, writer, server.create_initialization_options())

    asyncio.run(run())`

const commandRuntimeRoutes = Object.fromEntries(commandRoutes.map(route => [route.id, {
  module: route.module,
  moduleSha256: route.moduleSha256,
  tools: route.tools,
  directories: Object.keys(route.directories).sort(),
}]))

export const toolUniverseCommandProgram = String.raw`import asyncio
import contextlib
import hashlib
import importlib.metadata
import json
import os
from pathlib import Path
import subprocess
import sys
from types import SimpleNamespace

from mcp import types
from mcp.server import Server
from mcp.server.stdio import stdio_server

service = sys.argv[1]
route = json.loads(${JSON.stringify(JSON.stringify(commandRuntimeRoutes))})[service]
for environment in route["directories"]:
    directory = Path(os.environ.get(environment, "").strip())
    if not directory.is_absolute() or not directory.is_dir():
        raise RuntimeError("Set " + environment + " to an existing absolute directory")
    os.environ[environment] = str(directory.resolve(strict=True))

def sha256(path):
    if path.resolve(strict=True) != path or not path.is_file():
        raise RuntimeError("Expected a regular reviewed ToolUniverse file")
    return hashlib.sha256(path.read_bytes()).hexdigest()

package = importlib.metadata.distribution("tooluniverse")
module_path = Path(package.locate_file(route["module"].replace(".", "/") + ".py"))
if package.version != "${source.version}" or sha256(module_path) != route["moduleSha256"]:
    raise RuntimeError("ToolUniverse analysis module differs from the reviewed release")

if service == "ldsc":
    root = Path(sys.prefix).parent / "${toolUniverseLdscEngineDirectory}"
    manifest_file = root / "${toolUniverseLdscEngineManifestName}"
    if sha256(manifest_file) != "${toolUniverseLdscEngineManifestSha256}":
        raise RuntimeError("LDSC engine manifest differs from the reviewed installation")
    files = json.loads(manifest_file.read_text(encoding="utf-8"))["files"]
    expected = set(files) | {"${toolUniverseLdscEngineManifestName}", "ldscore"}
    if {path.relative_to(root).as_posix() for path in root.rglob("*")} != expected:
        raise RuntimeError("LDSC engine directory contains unexpected files")
    for relative, digest in files.items():
        if sha256(root / relative) != digest:
            raise RuntimeError("LDSC engine file differs from the reviewed installation")
    script = root / "ldsc.py"
else:
    script = Path(sys.executable).with_name("macs3")
    if importlib.metadata.version("macs3") != "3.0.4" or importlib.metadata.version("cykhash") != "2.0.1":
        raise RuntimeError("MACS3 requires the reviewed installed dependencies")
    if script.resolve(strict=True) != script or not script.is_file():
        raise RuntimeError("MACS3 console script must be in the reviewed virtual environment")

with contextlib.redirect_stdout(sys.stderr):
    module = importlib.import_module(route["module"])
    from tooluniverse.mcp_tool_registry import get_mcp_tool_registry
    registry = get_mcp_tool_registry()
    definitions = {name: registry[name] for name in route["tools"]}
    implementations = {name: definition["class"]() for name, definition in definitions.items()}
if Path(module.__file__).resolve() != module_path or any(type(tool).__module__ != module.__name__ for tool in implementations.values()):
    raise RuntimeError("ToolUniverse analysis import differs from the reviewed module")

def without_comma(resolve):
    def checked(value, **kwargs):
        path = resolve(value, **kwargs)
        if "," in str(path):
            raise ValueError("LDSC input and reference paths must not contain commas")
        return path
    return checked

def run_engine(argv, **kwargs):
    if service == "ldsc":
        if argv[:2] != ["python", str(script)]:
            raise ValueError("Unexpected LDSC engine invocation")
        cwd = Path(argv[argv.index("--out") + 1]).parent
        argv = [sys.executable, "-B", "-E", "-s", *argv[1:]]
    else:
        if argv[:2] != ["macs3", "callpeak"]:
            raise ValueError("Unexpected MACS3 engine invocation")
        cwd = Path(argv[len(argv) - argv[::-1].index("--outdir")])
        argv = [sys.executable, "-B", "-I", str(script), *argv[1:]]
    return subprocess.run(argv, cwd=cwd, **kwargs)

if service == "ldsc":
    module.LDSC_DIR = str(root)
    module.resolve_remote_data_path = without_comma(module.resolve_remote_data_path)
    module.resolve_remote_data_directory = without_comma(module.resolve_remote_data_directory)
module.subprocess = SimpleNamespace(run=run_engine, TimeoutExpired=subprocess.TimeoutExpired)
server = Server("ToolUniverse " + service)

@server.list_tools()
async def list_tools():
    return [types.Tool(name=name, description=definition["description"], inputSchema=definition["parameter_schema"])
            for name, definition in definitions.items()]

@server.call_tool()
async def call_tool(name, arguments):
    if name not in implementations:
        raise ValueError("Unknown reviewed ToolUniverse analysis tool")
    with contextlib.redirect_stdout(sys.stderr):
        result = implementations[name].run(arguments)
    return json.loads(json.dumps(result, allow_nan=False))

async def run():
    async with stdio_server() as (reader, writer):
        await server.run(reader, writer, server.create_initialization_options())

asyncio.run(run())`

const cpuRuntimeRoutes = Object.fromEntries(cpuRoutes.map(route => [route.id, {
  module: route.module, moduleSha256: route.moduleSha256, tool: route.tools[0], environment: Object.keys(route.directories)[0],
}]))

export const toolUniverseCpuDataProgram = String.raw`import asyncio
import builtins
import contextlib
import functools
import hashlib
import importlib.metadata
import json
import os
from pathlib import Path
import sys

service = sys.argv[1]
route = json.loads(${JSON.stringify(JSON.stringify(cpuRuntimeRoutes))})[service]
environment = route["environment"]
root = Path(os.environ.get(environment, "").strip())
if not root.is_absolute() or not root.is_dir():
    raise RuntimeError("Set " + environment + " to an existing absolute directory")
root = root.resolve(strict=True)
os.environ[environment] = str(root)

def regular_file(path):
    if path.resolve(strict=True) != path or not path.is_file():
        raise RuntimeError("Expected a regular reviewed ToolUniverse file")
    return path

package = importlib.metadata.distribution("tooluniverse")
module_path = regular_file(Path(package.locate_file(route["module"].replace(".", "/") + ".py")))
if package.version != "${source.version}" or hashlib.sha256(module_path.read_bytes()).hexdigest() != route["moduleSha256"]:
    raise RuntimeError("ToolUniverse CPU service module differs from the reviewed release")

with contextlib.redirect_stdout(sys.stderr):
    import torch
    if torch.__version__ != "${toolUniverseCpuTorch.version}" or torch.version.git_version != "${toolUniverseCpuTorch.revision}" or torch.version.cuda is not None:
        raise RuntimeError("Expected the reviewed CPU-only PyTorch release")
    module = importlib.import_module(route["module"])
if Path(module.__file__).resolve() != module_path:
    raise RuntimeError("ToolUniverse CPU service import differs from the reviewed module")

def run_pinnacle():
    checkpoint = regular_file(root / "pinnacle_embeds" / "ppi_embed_dict.pth")

    class CpuPinnacleTool(module.PinnaclePPITool):
        def __init__(self):
            self.embed_path = str(checkpoint)
            with regular_file(checkpoint).open("rb") as stream:
                self.ppi_dict = torch.load(stream, map_location="cpu", weights_only=True)
            if not isinstance(self.ppi_dict, dict) or any(
                not isinstance(key, str) or not isinstance(value, dict)
                for key, value in self.ppi_dict.items()
            ):
                raise ValueError("PINNACLE embeddings must map cell-type strings to dictionaries")

    module.PinnaclePPITool = CpuPinnacleTool
    module.print = functools.partial(builtins.print, file=sys.stderr)
    module.server.run(transport="stdio")

def run_tangram():
    from mcp import types
    from mcp.server import Server
    from mcp.server.stdio import stdio_server
    from tangram import mapping_utils
    from tooluniverse.mcp_tool_registry import get_mcp_tool_registry

    if importlib.metadata.version("tangram-sc") != "1.0.4":
        raise RuntimeError("Expected the reviewed Tangram release")
    for dependency, expected in [
        (mapping_utils, "1c677c2a7c9cadcdf7803bfef5608d63e41953a7137d882005e29eb7e52da6a2"),
        (mapping_utils.mo, "cdef02e75f66e38c353a83a2153d9b6698978be2b77961106954640e164eed7b"),
    ]:
        if hashlib.sha256(regular_file(Path(dependency.__file__)).read_bytes()).hexdigest() != expected:
            raise RuntimeError("Tangram runtime module differs from the reviewed release")

    class DensityMapper(mapping_utils.mo.Mapper):
        def __init__(self, *, d, **kwargs):
            # Preserve the RNA-count density prior while adapting pandas to the tensor constructor.
            density = module.np.asarray(d, dtype=module.np.float32) if d is not None else None
            super().__init__(d=density, **kwargs)

    mapping_utils.mo.Mapper = DensityMapper
    name = route["tool"]
    definition = get_mcp_tool_registry()[name]
    implementation = definition["class"]()
    if type(implementation).__module__ != module.__name__:
        raise RuntimeError("Unexpected ToolUniverse Tangram tool")
    server = Server("ToolUniverse Tangram")

    @server.list_tools()
    async def list_tools():
        return [types.Tool(name=name, description=definition["description"], inputSchema=definition["parameter_schema"])]

    @server.call_tool()
    async def call_tool(tool, arguments):
        if tool != name:
            raise ValueError("Unknown reviewed ToolUniverse Tangram tool")
        with contextlib.redirect_stdout(sys.stderr):
            result = implementation.run(arguments)
        return json.loads(json.dumps(result, allow_nan=False))

    async def run():
        async with stdio_server() as (reader, writer):
            await server.run(reader, writer, server.create_initialization_options())

    asyncio.run(run())

if service == "pinnacle":
    run_pinnacle()
else:
    run_tangram()`

const scviRuntimeRoutes = Object.fromEntries(scviRoutes.map(route => [route.id, {
  module: route.module,
  moduleSha256: route.moduleSha256,
  tool: route.tools[0],
  requirements: route.requirements.filter(requirement => !requirement.startsWith('torch==')),
}]))

export const toolUniverseScviDataProgram = String.raw`import asyncio
import contextlib
import hashlib
import importlib
from importlib import metadata
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory

from mcp import types
from mcp.server import Server
from mcp.server.stdio import stdio_server

service = sys.argv[1]
route = json.loads(${JSON.stringify(JSON.stringify(scviRuntimeRoutes))})[service]
environment = "TOOLUNIVERSE_REMOTE_DATA_ROOT"
root = Path(os.environ.get(environment, "").strip())
if not root.is_absolute() or not root.is_dir():
    raise RuntimeError("Set " + environment + " to an existing absolute directory")
os.environ[environment] = str(root.resolve(strict=True))

package = metadata.distribution("tooluniverse")
path = Path(package.locate_file(route["module"].replace(".", "/") + ".py"))
if (package.version != "${source.version}" or path.resolve(strict=True) != path
        or not path.is_file() or hashlib.sha256(path.read_bytes()).hexdigest() != route["moduleSha256"]):
    raise RuntimeError("ToolUniverse scVI service module differs from the reviewed release")
for requirement in route["requirements"]:
    dependency, expected = requirement.split("==")
    if metadata.version(dependency) != expected:
        raise RuntimeError("Unexpected " + dependency + " version in the reviewed scVI service")

with contextlib.redirect_stdout(sys.stderr):
    import torch
    if torch.__version__ != "${toolUniverseCpuTorch.version}" or torch.version.git_version != "${toolUniverseCpuTorch.revision}" or torch.version.cuda is not None:
        raise RuntimeError("Expected the reviewed CPU-only PyTorch release")
    if service == "cell2location":
        if metadata.version("opencv-python-headless") != "${cell2locationHeadlessRequirement.split('==')[1]}":
            raise RuntimeError("Unexpected headless OpenCV version in the reviewed cell2location service")
        import cv2  # Validate that the headless OpenCV extension loads in the service environment.
    module = importlib.import_module(route["module"])
    from scvi import settings
    from tooluniverse.mcp_tool_registry import get_mcp_tool_registry
    name = route["tool"]
    definition = get_mcp_tool_registry()[name]
    implementation = definition["class"]()
if Path(module.__file__).resolve() != path or type(implementation).__module__ != module.__name__:
    raise RuntimeError("Unexpected reviewed ToolUniverse scVI tool")

server = Server("ToolUniverse " + service)

@server.list_tools()
async def list_tools():
    return [types.Tool(name=name, description=definition["description"], inputSchema=definition["parameter_schema"])]

@server.call_tool()
async def call_tool(tool, arguments):
    if tool != name:
        raise ValueError("Unknown reviewed ToolUniverse scVI tool")
    # The service runs one synchronous analysis at a time. Keep training output in the call workspace.
    with TemporaryDirectory(prefix="tooluniverse-scvi-") as work, contextlib.chdir(work), contextlib.redirect_stdout(sys.stderr):
        logging_directory = settings.logging_dir
        settings.logging_dir = work
        try:
            result = implementation.run(arguments)
        finally:
            settings.logging_dir = logging_directory
    return json.loads(json.dumps(result, allow_nan=False))

async def run():
    async with stdio_server() as (reader, writer):
        await server.run(reader, writer, server.create_initialization_options())

asyncio.run(run())`

function toolUniverseSingleCellProgram(routes: typeof rRoutes | readonly [typeof monocle3Route] | readonly [typeof miloRoute]) {
  const registry = Object.fromEntries(routes.map(route => {
    const tool = isToolUniverseRService(route.id) ? toolUniverseRServices[route.id] : undefined
    return [route.id, {
      name: route.tools[0],
      module: route.module,
      moduleSha256: route.moduleSha256,
      requirements: route.requirements,
      ...(tool === undefined ? {} : { helper: tool.script, helperSha256: tool.installedSha256 }),
    }]
  }))
  const service = routes[0].id
  const needsR = isToolUniverseRService(service)
  const provider = needsR ? 'ToolUniverse R' : 'ToolUniverse single-cell'
  const checkRuntime = needsR ? String.raw`runtime = Path(sys.prefix).resolve(strict=True).parent / "${toolUniverseRRuntime.directory}"
launcher = runtime / "rscript"
helper = runtime / "helpers" / route["helper"]
reviewed_file(launcher, "${createHash('sha256').update(toolUniverseRLauncherFor(service)).digest('hex')}")
reviewed_file(helper, route["helperSha256"])
` : ''
  const bindRuntime = needsR ? String.raw`module._RSCRIPT = str(launcher)
module._R_SCRIPT = str(helper)
` : ''
  return String.raw`import asyncio
from contextlib import redirect_stdout
from hashlib import sha256
import importlib
from importlib import metadata
import json
import os
from pathlib import Path
import sys

from mcp import types
from mcp.server import Server
from mcp.server.stdio import stdio_server

service = sys.argv[1]
route = json.loads(${JSON.stringify(JSON.stringify(registry))})[service]
data = Path(os.environ.get("TOOLUNIVERSE_REMOTE_DATA_ROOT", "").strip())
if not data.is_absolute() or not data.is_dir():
    raise RuntimeError("Set TOOLUNIVERSE_REMOTE_DATA_ROOT to an existing absolute directory")
os.environ["TOOLUNIVERSE_REMOTE_DATA_ROOT"] = str(data.resolve(strict=True))


def reviewed_file(path, digest):
    if path.resolve(strict=True) != path or not path.is_file() or sha256(path.read_bytes()).hexdigest() != digest:
        raise RuntimeError("The installed ${provider} provider file differs from the reviewed release")


dist = metadata.distribution("tooluniverse")
if dist.version != "${source.version}":
    raise RuntimeError("Unexpected ${provider} provider version")
for requirement in route["requirements"]:
    package, version = requirement.split("==")
    if metadata.version(package) != version:
        raise RuntimeError("Unexpected " + package + " version in the ${provider} provider")
module_path = Path(dist.locate_file(route["module"].replace(".", "/") + ".py"))
reviewed_file(module_path, route["moduleSha256"])
${checkRuntime}
with redirect_stdout(sys.stderr):
    module = importlib.import_module(route["module"])
    from tooluniverse.mcp_tool_registry import get_mcp_tool_registry

name = route["name"]
definition = get_mcp_tool_registry()[name]
if Path(module.__file__).resolve(strict=True) != module_path or definition["class"].__module__ != module.__name__:
    raise RuntimeError("Unexpected ${provider} tool implementation")
${bindRuntime}implementation = definition["class"]()
server = Server("ToolUniverse " + service)

@server.list_tools()
async def list_tools():
    return [types.Tool(name=name, description=definition["description"], inputSchema=definition["parameter_schema"])]

@server.call_tool()
async def call_tool(tool, arguments):
    if tool != name:
        raise ValueError("Unknown reviewed ${provider} tool")
    with redirect_stdout(sys.stderr):
        result = implementation.run(arguments)
    return json.loads(json.dumps(result, allow_nan=False))

async def run():
    async with stdio_server() as (reader, writer):
        await server.run(reader, writer, server.create_initialization_options())

asyncio.run(run())`

}

export const toolUniverseRDataProgram = toolUniverseSingleCellProgram(rRoutes)
export const toolUniverseMonocle3DataProgram = toolUniverseSingleCellProgram([monocle3Route])
export const toolUniverseMiloDataProgram = toolUniverseSingleCellProgram([miloRoute])

const toolUniverseSequenceProgram = toolUniverseSequenceModelProgram(toolUniverseCpuTorch)

export function toolUniverseDataLaunch(command: string, plan: InstallPlan) {
  const route = reviewedToolUniverseDataPlan(plan)
  if (route === undefined) return undefined
  if (route.id === toolUniverseBoltz.id) return { command, args: ['-B', '-I', '-X', 'utf8', '-c', toolUniverseBoltzProgram(), route.id] }
  const program = route.id === celltypist.id ? toolUniverseCelltypistProgram
    : commandRoutes.some(command => command.id === route.id) ? toolUniverseCommandProgram
      : cpuRoutes.some(cpu => cpu.id === route.id) ? toolUniverseCpuDataProgram
        : scviRoutes.some(scvi => scvi.id === route.id) ? toolUniverseScviDataProgram
          : route.id === monocle3Route.id ? toolUniverseMonocle3DataProgram
            : isToolUniverseRService(route.id) ? toolUniverseRDataProgram
              : route.id === toolUniverseExpert.id ? toolUniverseExpertProgram
                : route.id === toolUniverseCompass.id ? toolUniverseCompassProgram
                  : toolUniverseSequenceModels.some(model => model.id === route.id) ? toolUniverseSequenceProgram
                    : route.id === toolUniverseChrombpnet.id ? toolUniverseChrombpnetProgram
                      : route.id === miloRoute.id ? toolUniverseMiloDataProgram : toolUniverseDataProgram
  return { command, args: ['-B', '-I', '-X', 'utf8', '-c', program, route.id] }
}
