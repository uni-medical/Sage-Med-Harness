const compassWheel = {
  version: '2.5.3',
  revision: '0e5c87665247e3a300f28282c8bbcc14e26973bd',
  filename: 'immuno_compass-2.5.3-py3-none-any.whl',
  url: 'https://files.pythonhosted.org/packages/0a/a7/dd18768fa2fc043be62fdf45ef90f2d01d1bc37633f9caeb1b443b78c61c/immuno_compass-2.5.3-py3-none-any.whl',
  integrity: 'sha256:b998b000b1a8551a711e53aba7e8d9003fd14b676a7712405e80c74b505a0ab8',
  bytes: 4346326,
} as const

const cpuTorch = {
  version: '2.10.0+cpu',
  revision: '449b1768410104d3ed79d3bcfe4ba1d65c7f22c0',
  filename: 'torch-2.10.0+cpu-cp313-cp313-manylinux_2_28_x86_64.whl',
  url: 'https://download-r2.pytorch.org/whl/cpu/torch-2.10.0%2Bcpu-cp313-cp313-manylinux_2_28_x86_64.whl',
  integrity: 'sha256:8d316e5bf121f1eab1147e49ad0511a9d92e4c45cc357d1ab0bee440da71a095',
  bytes: 188942509,
} as const
const cpuVision = {
  version: '0.25.0+cpu',
  revision: '8ac84ee75afb1c327902156b5336f56ad63b7e2f',
  filename: 'torchvision-0.25.0+cpu-cp313-cp313-manylinux_2_28_x86_64.whl',
  url: 'https://download-r2.pytorch.org/whl/cpu/torchvision-0.25.0%2Bcpu-cp313-cp313-manylinux_2_28_x86_64.whl',
  integrity: 'sha256:90eec299e1f82cfaf080ccb789df3838cb9a54b57e2ebe33852cd392c692de5c',
  bytes: 1927490,
} as const
const cpuAudio = {
  version: '2.10.0+cpu',
  revision: '27b7ebdebd2d2e4d34a2f5c05b0fb26efbd1da63',
  filename: 'torchaudio-2.10.0+cpu-cp313-cp313-manylinux_2_28_x86_64.whl',
  url: 'https://download-r2.pytorch.org/whl/cpu/torchaudio-2.10.0%2Bcpu-cp313-cp313-manylinux_2_28_x86_64.whl',
  integrity: 'sha256:9b07ad143c5d7727a48aa6923991b8d7a06a6b3c78dedee6a1aa46ff16ad3db2',
  bytes: 414356,
} as const

const cpuTorchWin = {
  version: '2.10.0+cpu',
  revision: '449b1768410104d3ed79d3bcfe4ba1d65c7f22c0',
  filename: 'torch-2.10.0+cpu-cp313-cp313-win_amd64.whl',
  url: 'https://download-r2.pytorch.org/whl/cpu/torch-2.10.0%2Bcpu-cp313-cp313-win_amd64.whl',
  integrity: 'sha256:b719da5af01b59126ac13eefd6ba3dd12d002dc0e8e79b8b365e55267a8189d3',
  bytes: 113670411,
  downloadParts: 12,
} as const
const cpuVisionWin = {
  version: '0.25.0+cpu',
  revision: '8ac84ee75afb1c327902156b5336f56ad63b7e2f',
  filename: 'torchvision-0.25.0+cpu-cp313-cp313-win_amd64.whl',
  url: 'https://download-r2.pytorch.org/whl/cpu/torchvision-0.25.0%2Bcpu-cp313-cp313-win_amd64.whl',
  integrity: 'sha256:783c8fc580bbfc159bff52f4f72cdd538e42b32956e70dffa42b940db114e151',
  bytes: 4322022,
} as const
const cpuAudioWin = {
  version: '2.10.0+cpu',
  revision: '27b7ebdebd2d2e4d34a2f5c05b0fb26efbd1da63',
  filename: 'torchaudio-2.10.0+cpu-cp313-cp313-win_amd64.whl',
  url: 'https://download-r2.pytorch.org/whl/cpu/torchaudio-2.10.0%2Bcpu-cp313-cp313-win_amd64.whl',
  integrity: 'sha256:ef9a3bc9c0dcbb766775f60bb4e1f5dc02801db0367bc45a6c76e98e041968af',
  bytes: 473216,
} as const

export const toolUniverseCompassWheels = [cpuTorch, cpuVision, cpuAudio, compassWheel] as const

export function toolUniverseCompassWheelsFor(platform: string) {
  if (platform === 'win32-x64') return [cpuTorchWin, cpuVisionWin, cpuAudioWin, compassWheel] as const
  return toolUniverseCompassWheels
}

export const toolUniverseCompass = {
  id: 'compass',
  serverName: 'tooluniverse-compass',
  tools: ['run_compass_prediction'],
  module: 'tooluniverse.remote.immune_compass.compass_tool',
  moduleSha256: '3fc7894cb2aa2c1fe5db44f325a7b230e61dbf2c51a58d2149d684b4053dc1f7',
  requirements: [
    'fastmcp==3.4.13', 'immuno-compass==2.5.3', 'mcp==1.30.0', 'safetensors==0.8.0',
    'torch==2.10.0', 'torchaudio==2.10.0', 'torchvision==0.25.0',
  ],
  directories: {
    COMPASS_SAFE_MODEL_DIR: 'containing metadata.json, model.safetensors and preprocessing.npz',
    TOOLUNIVERSE_REMOTE_DATA_ROOT: 'containing the local COMPASS TPM input tables',
  },
  optionalEnvRefs: [],
}

const compassModelSha256 = '61991e83cd62460c742b51c2b9da51a37257a8e39c563c987ff9ce7b8b9157ee'
const compassTuneSha256 = 'c03c26640196ef18b4fdc12e84f365c725ea82cfe435e95bf7d291ab8167d235'

export const toolUniverseCompassProgram = String.raw`import contextlib
import hashlib
import importlib
import importlib.metadata
import os
from pathlib import Path
import sys

for name in ("COMPASS_SAFE_MODEL_DIR", "TOOLUNIVERSE_REMOTE_DATA_ROOT"):
    directory = Path(os.environ.get(name, "").strip())
    if not directory.is_absolute() or not directory.is_dir():
        raise RuntimeError("Set " + name + " to an existing absolute directory")
    os.environ[name] = str(directory.resolve(strict=True))
os.environ["COMPASS_DEVICE"] = "cpu"

def reviewed_module(distribution, name, expected):
    path = Path(distribution.locate_file(name.replace(".", "/") + ".py"))
    if path.resolve(strict=True) != path or not path.is_file():
        raise RuntimeError("Expected a regular reviewed COMPASS module")
    with path.open("rb") as source:
        if hashlib.file_digest(source, "sha256").hexdigest() != expected:
            raise RuntimeError("COMPASS module differs from the reviewed release: " + name)
    return path

def import_reviewed(name, path):
    module = importlib.import_module(name)
    if Path(module.__file__).resolve() != path:
        raise RuntimeError("COMPASS imported a different module: " + name)
    return module

provider = importlib.metadata.distribution("tooluniverse")
engine = importlib.metadata.distribution("immuno-compass")
if provider.version != "1.5.1" or engine.version != "${compassWheel.version}":
    raise RuntimeError("Expected the reviewed ToolUniverse and COMPASS releases")
module_name = "${toolUniverseCompass.module}"
module_path = reviewed_module(provider, module_name, "${toolUniverseCompass.moduleSha256}")
model_path = reviewed_module(engine, "compass.model.model", "${compassModelSha256}")
tune_path = reviewed_module(engine, "compass.model.tune", "${compassTuneSha256}")

with contextlib.redirect_stdout(sys.stderr):
    import torch
    if (
        torch.__version__ != "${cpuTorch.version}"
        or torch.version.git_version != "${cpuTorch.revision}"
        or torch.version.cuda is not None
        or importlib.metadata.version("torchvision") != "${cpuVision.version}"
        or importlib.metadata.version("torchaudio") != "${cpuAudio.version}"
    ):
        raise RuntimeError("Expected the reviewed CPU-only PyTorch dependencies for COMPASS")
    import_reviewed("compass.model.model", model_path)
    import_reviewed("compass.model.tune", tune_path)
    module = import_reviewed(module_name, module_path)

module.server.run(transport="stdio", show_banner=False)
`
