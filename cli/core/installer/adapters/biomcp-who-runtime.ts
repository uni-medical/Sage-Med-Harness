// LOCKED: false
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import {intakeChild, readIntakeFile} from '../../shared/fs-lock.js'
import { venvPython } from '../engine/python.js'
import { providerEnvironment } from '../engine/shared.js'
import type { InstallPlan } from '../engine/types.js'
import type { run } from '../../shared/process.js'
import { repoPath } from '../../shared/paths.js'

const directory = 'architecture/experiments/25-who-vaccines-and-apis/scripts'
export const BIOMCP_WHO = {
  repository: 'https://github.com/genomoncology/biomcp',
  revision: '867e2efea8bfb6ccd6aad2cc93ef353c1bb8c2ab',
  packageName: 'who-vaccines-and-apis-spike',
  version: '0.1.0',
  directory,
  manifest: directory + '/pyproject.toml',
  manifestSha256: 'ef984dae536a84463ff2b886351c5c3bb41a53c3dbc2e8383578001d703f4e08',
  policy: 'biomcp-who-shared-workspace-v1',
  receipt: 'dsh-med-biomcp-who.json',
} as const

const commands = new Set([
  'who-vaccines-schema-probe', 'who-vaccines-vaccine-identity-probe', 'who-vaccines-api-linkage-probe',
  'who-vaccines-metadata-probe', 'who-vaccines-run-all-probes', 'who-vaccines-build-full-scale',
  'who-vaccines-regression-control', 'who-vaccines-validate',
])

interface WhoSource {
  repository?: string | undefined
  revision?: string | undefined
  packageName?: string | undefined
  version?: string | undefined
  directory?: string | undefined
  bin?: string | undefined
  sourceManifest?: string | undefined
  sourceEvidence?: Record<string, string> | undefined
}

export function isBiomcpWhoSource(source: WhoSource): boolean {
  return source.repository?.toLowerCase() === BIOMCP_WHO.repository && source.revision === BIOMCP_WHO.revision
    && source.packageName === BIOMCP_WHO.packageName && source.version === BIOMCP_WHO.version
    && source.directory === BIOMCP_WHO.directory && source.sourceManifest === BIOMCP_WHO.manifest
    && source.sourceEvidence?.[BIOMCP_WHO.manifest] === BIOMCP_WHO.manifestSha256
    && source.bin !== undefined && commands.has(source.bin)
}

export function isReviewedBiomcpWhoRuntime(plan: InstallPlan): boolean {
  const d = plan.details
  return plan.type === 'cli' && d.providerKind === 'github-pypi' && d.sourceBuildPolicy === BIOMCP_WHO.policy
    && d.bin === d.entrypoint && isBiomcpWhoSource({ ...d, directory: d.subpath, revision: plan.revision })
    && plan.resolvedSource.toLowerCase() === `github:genomoncology/biomcp?path=${encodeURIComponent(BIOMCP_WHO.directory)}&bin=${d.bin!}#${BIOMCP_WHO.revision}`.toLowerCase()
}

function usesWhoRuntime(plan: InstallPlan): boolean {
  if (plan.details.sourceBuildPolicy !== BIOMCP_WHO.policy) return false
  if (!isReviewedBiomcpWhoRuntime(plan)) throw new Error('The WHO CLI workspace requires its fixed BioMCP source and console entry point')
  return true
}

function replaceOne(original: string, pattern: string, replacement: string): string {
  if (original.split(pattern).length !== 2) throw new Error('The fixed BioMCP WHO patch location differs from the reviewed source')
  return original.replace(pattern, () => replacement)
}

const renderIo = (original: string): string => {
  let source = replaceOne(original, 'from pathlib import Path', 'from pathlib import Path\nfrom tempfile import NamedTemporaryFile')
  source = replaceOne(source, 'EXPERIMENT_ROOT = SCRIPT_DIR.parent',
    'EXPERIMENT_ROOT = Path(os.environ.get("BIOMCP_WHO_WORKSPACE", ".biomcp-who-vaccines")).expanduser().absolute()')
  source = replaceOne(source, 'payload = response.read()\n    if cache_path is not None:', `payload = response.read(32 * 1024 * 1024 + 1)
    if not payload or len(payload) > 32 * 1024 * 1024:
        raise ValueError("The public WHO response is empty or exceeds the allowed size.")
    if cache_path is not None:`)
  source = replaceOne(source, '        cache_path.write_bytes(payload)', '        write_bytes(cache_path, payload)')
  return replaceOne(source, `def write_json(path: Path, payload: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps(to_plain_data(payload), indent=2, sort_keys=True) + "\\n",
        encoding="utf-8",
    )`, `def write_bytes(path: Path, payload: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with NamedTemporaryFile(dir=path.parent, prefix=".report-", delete=False) as stream:
            temporary = Path(stream.name)
            stream.write(payload)
        os.replace(temporary, path)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def write_json(path: Path, payload: Any) -> None:
    content = json.dumps(to_plain_data(payload), indent=2, sort_keys=True) + "\\n"
    write_bytes(path, content.encode("utf-8"))`)
}

const renderIdentity = (original: string): string => {
  let source = replaceOne(original, '    ensure_work_dirs,\n)', '    ensure_work_dirs,\n    write_json,\n)')
  source = replaceOne(source, `        MYCHEM_CACHE_PATH.parent.mkdir(parents=True, exist_ok=True)
        MYCHEM_CACHE_PATH.write_text(
            json.dumps(self.cache, indent=2, sort_keys=True) + "\\n",
            encoding="utf-8",
        )`, '        write_json(MYCHEM_CACHE_PATH, self.cache)')
  return replaceOne(source, '                    payload = json.loads(response.read().decode("utf-8"))', `                    content = response.read(16 * 1024 * 1024 + 1)
                if len(content) > 16 * 1024 * 1024:
                    raise ValueError("The public MyChem response exceeds the allowed size.")
                payload = json.loads(content)
                if not isinstance(payload, dict) or not isinstance(payload.get("hits"), list):
                    raise ValueError("The public MyChem service returned an invalid result.")`)
}

const renderProbes = (original: string): string => {
  const source = replaceOne(original, `PROBE_RUNNERS = {
    "schema_comparison": write_schema_probe_result,
    "vaccine_identity": write_vaccine_identity_probe_result,
    "api_linkage": write_api_linkage_probe_result,
    "metadata_and_devices": write_metadata_probe_result,
}`, `PROBE_RUNNERS = {
    "schema_comparison": (write_schema_probe_result, build_schema_probe_payload),
    "vaccine_identity": (write_vaccine_identity_probe_result, build_vaccine_identity_probe_payload),
    "api_linkage": (write_api_linkage_probe_result, build_api_linkage_probe_payload),
    "metadata_and_devices": (write_metadata_probe_result, build_metadata_probe_payload),
}`)
  return replaceOne(source, `def run_probe_suite() -> tuple[dict[str, dict[str, Any]], dict[str, float]]:
    probe_payloads: dict[str, dict[str, Any]] = {}
    stage_timings: dict[str, float] = {}
    for name, runner in PROBE_RUNNERS.items():
        payload, elapsed = time_call(runner)
        probe_payloads[name] = payload
        stage_timings[f"{name}_seconds"] = elapsed
    stage_timings["total_seconds"] = round(sum(stage_timings.values()), 4)
    write_probe_summary(probe_payloads, stage_timings)
    return probe_payloads, stage_timings`, `def run_probe_suite(*, write_results: bool = True) -> tuple[dict[str, dict[str, Any]], dict[str, float]]:
    probe_payloads: dict[str, dict[str, Any]] = {}
    stage_timings: dict[str, float] = {}
    for name, (write_probe, build_probe) in PROBE_RUNNERS.items():
        payload, elapsed = time_call(write_probe if write_results else build_probe)
        probe_payloads[name] = payload
        stage_timings[f"{name}_seconds"] = elapsed
    stage_timings["total_seconds"] = round(sum(stage_timings.values()), 4)
    if write_results:
        write_probe_summary(probe_payloads, stage_timings)
    return probe_payloads, stage_timings`)
}

const renderReports = (original: string): string => {
  let source = replaceOne(original, '    baseline_payloads = {name: read_json(path) for name, path in PROBE_RESULT_PATHS.items()}', `    if not PROBE_SUMMARY_PATH.is_file():
        raise ValueError("Run who-vaccines-run-all-probes in this workspace to write a baseline first.")
    summary = read_json(PROBE_SUMMARY_PATH)
    baseline_payloads = summary.get("results") if isinstance(summary, dict) else None
    if (not isinstance(baseline_payloads, dict)
            or baseline_payloads.keys() != PROBE_RESULT_PATHS.keys()
            or any(not isinstance(payload, dict) for payload in baseline_payloads.values())):
        raise ValueError("The WHO baseline is invalid. Regenerate it with who-vaccines-run-all-probes.")`)
  source = replaceOne(source, '    current_payloads, stage_timings = run_probe_suite()',
    '    current_payloads, stage_timings = run_probe_suite(write_results=False)')
  return replaceOne(source, '"baseline_paths": {name: str(path.resolve()) for name, path in PROBE_RESULT_PATHS.items()},',
    '"baseline_paths": {name: str(PROBE_SUMMARY_PATH.resolve()) for name in PROBE_RESULT_PATHS},')
}

const files = [
  { name: 'cli.py', original: '14b7a02e1a257747d3c2710b8a78cb4963b406ed975d976d661157e96025c18e',
    patched: '8a989cba850e91e59728f638c1d01ec67b9bd684e222fe35d5aa4d2f9b15b756' },
  { name: 'io.py', original: '546add4542d1bc001a66df0b34a8b7685b940e53704f820a8da3372955ce6ba2',
    patched: '3aad89cb1c80635a985421f003c94a1a96268020380c574008cf197f9ca8b34d', render: renderIo },
  { name: 'identity.py', original: '94df5f98e723b1e89e54a126b741ae0827937c023f55f4c3ddd9d3359bf6ee4d',
    patched: '891d0a047ebe3643d0cb358f28ec41d7b4644fac11abb67cb0a5ae6843f58e00', render: renderIdentity },
  { name: 'probes.py', original: 'a6004707eb9887ff57f347f38c8b5405317d026ed1dab8966c81efe41f8b877c',
    patched: '085f28e6653ad76f12c2ffa6b0783154579e9a8f13d6b10f183dc22dada922a8', render: renderProbes },
  { name: 'reports.py', original: '548c88cfc94a2007d85f5a5173ce9af405ce5b7853b569f39fc7483e7045bb85',
    patched: '0a6796aaf5b0ca2b98260b12b793f40a38d850d08b14dc7c7ff3949ce2b6dbf4', render: renderReports },
]
const sha = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')

export async function prepareBiomcpWhoSource(plan: InstallPlan, work: string): Promise<void> {
  if (!usesWhoRuntime(plan)) return
  const prepared = []
  for (const file of files) {
    const path = intakeChild(work, `who_vaccines_apis/${file.name}`)
    const original = await readIntakeFile(path, false, 128 * 1024)
    if (original === undefined || sha(original) !== file.original) throw new Error(`BioMCP WHO source changed: ${file.name}`)
    const patched = file.render === undefined
      ? await readFile(join(repoPath('installPythonOverlaysDir'), 'biomcp_who_cli.py'))
      : Buffer.from(file.render(original.toString('utf8')))
    if (sha(patched) !== file.patched) throw new Error(`BioMCP WHO overlay changed: ${file.name} (${sha(patched)})`)
    prepared.push({ path, patched })
  }
  for (const file of prepared) await writeFile(file.path, file.patched)
}

export async function verifyBiomcpWhoRuntime(plan: InstallPlan, provider: string, runner: typeof run, mode: 'install' | 'reuse'): Promise<void> {
  if (!usesWhoRuntime(plan)) return
  const selected = await runner([venvPython(provider), '-I', '-B', '-c', "import sysconfig; print(sysconfig.get_path('purelib'))"],
    { cwd: provider, env: providerEnvironment(), timeoutMs: 30_000, maxOutputBytes: 16_000 })
  const site = selected.stdout.trim()
  const sitePath = relative(provider, site).split(sep).join('/')
  if (selected.exitCode !== 0 || !isAbsolute(site) || !/^venv\/(?:Lib|lib\/python3\.\d+)\/site-packages$/.test(sitePath)) {
    throw new Error('The BioMCP WHO installed library is outside the reviewed provider')
  }
  const evidence = []
  for (const file of files) {
    const path = join(site, 'who_vaccines_apis', file.name)
    const bytes = await readIntakeFile(path, false, 128 * 1024)
    if (bytes === undefined || sha(bytes) !== file.patched) throw new Error(`Installed BioMCP WHO module changed: ${file.name}`)
    evidence.push({ path: relative(provider, path).split(sep).join('/'), sha256: file.patched })
  }
  const receipt = join(provider, BIOMCP_WHO.receipt)
  const record = JSON.stringify({ schemaVersion: 1, policy: BIOMCP_WHO.policy, revision: BIOMCP_WHO.revision, files: evidence }, null, 2) + '\n'
  if (mode === 'install') await writeFile(receipt, record, { flag: 'wx' })
  else if ((await readIntakeFile(receipt, false, 16 * 1024))?.toString('utf8') !== record) throw new Error('The BioMCP WHO adaptation receipt changed')
}
