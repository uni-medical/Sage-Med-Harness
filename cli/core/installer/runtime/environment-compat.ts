// LOCKED: false
import {spawnSync} from 'node:child_process'
import {existsSync} from 'node:fs'

export interface LocalRuntimeEnvironment {
  hasGpu: boolean
  pythonAvailable: boolean
  installedPythonPackages: ReadonlySet<string>
}

export interface EntryRuntimeCompatibility {
  status: 'compatible' | 'missing-deps' | 'requires-gpu' | 'neutral'
  missingDeps: string[]
  requiresGpu: boolean
  scoreMultiplier: number
}

const PROBED_PYTHON_PACKAGES = [
  'openslide', 'tifffile', 'skimage', 'cv2', 'scipy', 'numpy', 'pandas',
  'matplotlib', 'sklearn', 'statsmodels', 'pingouin', 'torch', 'torchvision',
  'tiatoolbox', 'cellpose', 'histolab', 'pathml', 'scanpy', 'anndata',
  'Bio', 'pydicom', 'nibabel', 'SimpleITK', 'rdkit', 'squidpy', 'stardist',
] as const

const SPECIALIZED_PACKAGE_PATTERNS: ReadonlyArray<{pkg: string; label: string; pattern: RegExp}> = [
  {pkg: 'tiatoolbox', label: 'tiatoolbox', pattern: /\btiatoolbox\b/i},
  {pkg: 'pathml', label: 'pathml', pattern: /\bpathml\b/i},
  {pkg: 'histolab', label: 'histolab', pattern: /\bhistolab\b/i},
  {pkg: 'cellpose', label: 'cellpose', pattern: /\b(?:cellpose|cpsam)\b/i},
  {pkg: 'stardist', label: 'stardist', pattern: /\bstardist\b/i},
  {pkg: 'scanpy', label: 'scanpy', pattern: /\bscanpy\b/i},
  {pkg: 'squidpy', label: 'squidpy', pattern: /\bsquidpy\b/i},
  {pkg: 'pydicom', label: 'pydicom', pattern: /\bpydicom\b/i},
  {pkg: 'nibabel', label: 'nibabel', pattern: /\bnibabel\b/i},
  {pkg: 'SimpleITK', label: 'SimpleITK', pattern: /\bsimpleitk\b/i},
  {pkg: 'rdkit', label: 'rdkit', pattern: /\brdkit\b/i},
]

const STANDARD_CPU_PATTERNS: ReadonlyArray<{pkg: string; pattern: RegExp}> = [
  {pkg: 'openslide', pattern: /\bopenslide\b/i},
  {pkg: 'tifffile', pattern: /\btifffile\b/i},
  {pkg: 'skimage', pattern: /\b(?:scikit-image|skimage)\b/i},
  {pkg: 'cv2', pattern: /\b(?:opencv|cv2)\b/i},
  {pkg: 'scipy', pattern: /\bscipy\b/i},
  {pkg: 'numpy', pattern: /\bnumpy\b/i},
  {pkg: 'pandas', pattern: /\bpandas\b/i},
  {pkg: 'pingouin', pattern: /\bpingouin\b/i},
  {pkg: 'statsmodels', pattern: /\bstatsmodels\b/i},
]

const GPU_FOUNDATION_PATTERN = /\b(?:h-optimus-0|prov-gigapath|virchow|conch|uni\b.*foundation|foundation[- ]model|cpsam|cuda-only|requires[- ]gpu|gpu[- ]required)\b/i

let cachedEnvironment: LocalRuntimeEnvironment | undefined

/** 数据：当前运行宿主设备与 Python 环境；算法：单进程只探查一次，使用只读隔离标志 -I 避免执行当前目录代码。 */
export function probeLocalEnvironment(forceRefresh = false): LocalRuntimeEnvironment {
  if (cachedEnvironment && !forceRefresh) return cachedEnvironment
  const hasGpu = process.platform === 'linux' && (existsSync('/dev/nvidia0') || existsSync('/dev/nvidiactl'))
  const installed = new Set<string>()
  let pythonAvailable = false
  const probeScript = 'import importlib.util, json; pkgs=' + JSON.stringify(PROBED_PYTHON_PACKAGES) + '; print(json.dumps([p for p in pkgs if importlib.util.find_spec(p) is not None]))'
  for (const exe of ['python3', 'python']) {
    const out = spawnSync(exe, ['-I', '-c', probeScript], {encoding: 'utf8', timeout: 4000, maxBuffer: 64 * 1024})
    if (out.status === 0 && typeof out.stdout === 'string' && out.stdout.trim()) {
      try {
        const list = JSON.parse(out.stdout.trim()) as unknown
        if (Array.isArray(list)) {
          pythonAvailable = true
          for (const item of list) if (typeof item === 'string') installed.add(item)
          break
        }
      } catch { /* ignore malformed probe output */ }
    }
  }
  cachedEnvironment = {hasGpu, pythonAvailable, installedPythonPackages: installed}
  return cachedEnvironment
}

/** 数据：Skill 显示名；算法：归一化镜像标题，折叠来自不同镜像仓库的同名重复 Skill。 */
export function canonicalSkillTitle(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/^bio\s+/, '')
    .replace(/\s+(?:wsi\s+)?processing$/, '')
    .replace(/\s+toolkit$/, '')
    .trim()
}

/** 数据：候选 Entry 文本元数据与本地环境；算法：根据明确声明的依赖和硬件要求标注本地兼容性，不猜测未声明依赖。 */
export function assessEntryCompatibility(
  entry: {type: string; name: string; description: string; tags: string[]},
  env: LocalRuntimeEnvironment = probeLocalEnvironment(),
): EntryRuntimeCompatibility {
  if (entry.type === 'dsh-plugin') {
    return {status: 'compatible', missingDeps: [], requiresGpu: false, scoreMultiplier: 1.0}
  }
  const text = `${entry.name} ${entry.description} ${entry.tags.join(' ')}`
  const missingDeps: string[] = []
  let matchedSpecialized = 0
  for (const rule of SPECIALIZED_PACKAGE_PATTERNS) {
    if (rule.pattern.test(text)) {
      matchedSpecialized++
      if (env.pythonAvailable && !env.installedPythonPackages.has(rule.pkg)) missingDeps.push(rule.label)
    }
  }
  const requiresGpu = GPU_FOUNDATION_PATTERN.test(text)
  if (requiresGpu && !env.hasGpu) {
    return {status: 'requires-gpu', missingDeps, requiresGpu: true, scoreMultiplier: 0.35}
  }
  if (missingDeps.length > 0) {
    return {status: 'missing-deps', missingDeps, requiresGpu, scoreMultiplier: 0.45}
  }
  const explicitCpu = /\bcpu[- ]?(?:runnable|only|compatible|first)\b/i.test(text)
  const matchedStandard = STANDARD_CPU_PATTERNS.filter(rule => rule.pattern.test(text) && env.installedPythonPackages.has(rule.pkg)).length
  if (explicitCpu || matchedSpecialized > 0 || matchedStandard >= 2) {
    return {status: 'compatible', missingDeps: [], requiresGpu: false, scoreMultiplier: explicitCpu ? 1.45 : 1.2}
  }
  return {status: 'neutral', missingDeps: [], requiresGpu: false, scoreMultiplier: 1.0}
}
