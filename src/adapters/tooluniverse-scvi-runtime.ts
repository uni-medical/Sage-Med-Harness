export const toolUniverseScviWheel = {
  revision: '8bbb34c5556f6fa3f13b50a80aeffc20adbbb524',
  filename: 'scvi_tools-1.5.3-py3-none-any.whl',
  url: 'https://files.pythonhosted.org/packages/49/78/632c5ece564ce7bdff3015f28bcc0048e65c00ecc718eef0ed61edd36487/scvi_tools-1.5.3-py3-none-any.whl',
  integrity: 'sha256:588db6fadaa61f790bc650cbc79fdd8b860f0993ba409de96bb2a53a0451820e',
  bytes: 736547,
} as const

export const toolUniverseScanviPyroWheel = {
  revision: 'a31bc1784707268cd79df77ead4c7a47062f0193',
  filename: 'pyro_ppl-1.9.2-py3-none-any.whl',
  url: 'https://files.pythonhosted.org/packages/45/65/bc5253ac2542e25fac17f7ede4946f9f70f5b415fe788f49c3d31e548a58/pyro_ppl-1.9.2-py3-none-any.whl',
  integrity: 'sha256:4fa9a96e1af113a8b2bdf5d54299f6a86b05aa6f1be1761f520a7114c186902a',
  bytes: 760692,
} as const

export const toolUniverseCell2locationPyroWheel = {
  revision: '64e71eee1c14dc926d5cbc5e762b6337bb4750a6',
  filename: 'pyro_ppl-1.9.1-py3-none-any.whl',
  url: 'https://files.pythonhosted.org/packages/ed/37/def183a2a2c8619d92649d62fe0622c4c6c62f60e4151e8fbaa409e7d5ab/pyro_ppl-1.9.1-py3-none-any.whl',
  integrity: 'sha256:91fb2c8740d9d3bd548180ac5ecfa04552ed8c471a1ab66870180663b8f09852',
  bytes: 755956,
} as const

export const toolUniverseCell2locationSource = {
  revision: '20afdf2ddbd651434e664129547adb8a204044fc',
  filename: 'cell2location-0.1.5.tar.gz',
  url: 'https://files.pythonhosted.org/packages/14/c5/3c082253b4ca086fea9a336c2ac945e84fdcd486eebb563785daef23f95a/cell2location-0.1.5.tar.gz',
  integrity: 'sha256:b2e917bdabab3a35e25da43a23c762c840bf2333b79ada85d0f6d54fb70cc819',
  bytes: 106154,
} as const

export const toolUniverseCell2locationOpenCvWheel = {
  filename: 'opencv_python_headless-5.1.0.95-cp37-abi3-manylinux_2_28_x86_64.whl',
  url: 'https://files.pythonhosted.org/packages/c2/be/cdf44e32b580af6c0e8f237665c538e6a5a37872f865e92e08fb854d5fd9/opencv_python_headless-5.1.0.95-cp37-abi3-manylinux_2_28_x86_64.whl',
  integrity: 'sha256:7d387d4a64abe0c737440d38b5a90822f9bbcc10c8ce06a35904d6ecf7a2fb30',
  bytes: 63704594,
} as const

export const toolUniverseCell2locationOpenCvWindowsWheel = {
  filename: 'opencv_python_headless-5.1.0.95-cp37-abi3-win_amd64.whl',
  url: 'https://files.pythonhosted.org/packages/26/d1/a52c8d8e1cecf86725930170dfba1c7c1f59674ac8f131e96583aa41433d/opencv_python_headless-5.1.0.95-cp37-abi3-win_amd64.whl',
  integrity: 'sha256:2fd11ce2e88feb28869ad5762a31546ce0062e7c55c130c425ccd3918a19e4fa',
  bytes: 47789463,
} as const

export function toolUniverseCell2locationOpenCvWheelFor(platform: string) {
  return platform === 'win32-x64' ? toolUniverseCell2locationOpenCvWindowsWheel : toolUniverseCell2locationOpenCvWheel
}

export const cell2locationHeadlessRequirement = 'opencv-python-headless==5.1.0.95'
export const cell2locationHeadlessEdit = 'cell2location-headless-opencv-v1'
export const cell2locationSourceRoot = 'cell2location-0.1.5'

// The CLI has checked the complete source archive before this script runs.
export const cell2locationHeadlessSourceScript = String.raw`from hashlib import sha256
from pathlib import Path, PurePosixPath
import sys
import tarfile

archive, target = map(Path, sys.argv[1:3])
source_root = "${cell2locationSourceRoot}"
target.mkdir()
with tarfile.open(archive, "r:gz") as source:
    seen = set()
    size = 0
    for entry in source:
        path = PurePosixPath(entry.name)
        name = path.as_posix()
        if (path.is_absolute() or not path.parts or path.parts[0] != source_root
                or ".." in path.parts or "\\" in entry.name or ":" in entry.name
                or name != entry.name.rstrip("/") or name in seen
                or not (entry.isdir() or entry.isreg())):
            raise ValueError("Unexpected cell2location source archive member")
        seen.add(name)
        size += entry.size
        if len(seen) > 128 or size > 1024 * 1024:
            raise ValueError("Reviewed cell2location archive exceeds its source limits")
    source.extractall(target, filter="data")

manifest = target / source_root / "setup.cfg"
data = manifest.read_bytes()
if sha256(data).hexdigest() != "4aa43baa70aee594ad397b5ce5d1bef8599d6ad1bd95a1b7dedfa0a062918d33":
    raise ValueError("Unexpected cell2location dependency manifest")
adapted = data.replace(b"\topencv-python\n", b"\t${cell2locationHeadlessRequirement}\n")
if sha256(adapted).hexdigest() != "bcbc8295d29d326cc691eff8edc659ce676e4075f0e16cece769cb32ccd12f14":
    raise ValueError("Unexpected headless cell2location dependency edit")
manifest.write_bytes(adapted)`
