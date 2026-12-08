import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {lstat,readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {guardPath} from './paths.js'
import {readComponentReceipt} from './component-home.js'

export const biomcpWhoRevision = 'biomcp-who-shared-workspace-v1'
const revision = '867e2efea8bfb6ccd6aad2cc93ef353c1bb8c2ab'
const directory = 'architecture/experiments/25-who-vaccines-and-apis/scripts'
const manifest = directory+'/pyproject.toml'
const receipt = 'dsh-med-biomcp-who.json'
const commands = new Set([
  'who-vaccines-schema-probe','who-vaccines-vaccine-identity-probe','who-vaccines-api-linkage-probe',
  'who-vaccines-metadata-probe','who-vaccines-run-all-probes','who-vaccines-build-full-scale',
  'who-vaccines-regression-control','who-vaccines-validate',
])
const expected = [
  ['cli.py','8a989cba850e91e59728f638c1d01ec67b9bd684e222fe35d5aa4d2f9b15b756'],
  ['io.py','3aad89cb1c80635a985421f003c94a1a96268020380c574008cf197f9ca8b34d'],
  ['identity.py','891d0a047ebe3643d0cb358f28ec41d7b4644fac11abb67cb0a5ae6843f58e00'],
  ['probes.py','085f28e6653ad76f12c2ffa6b0783154579e9a8f13d6b10f183dc22dada922a8'],
  ['reports.py','0a6796aaf5b0ca2b98260b12b793f40a38d850d08b14dc7c7ff3949ce2b6dbf4'],
]
const digest = bytes => createHash('sha256').update(bytes).digest('hex')

function isBiomcpWhoPlan(plan) {
  const d = plan?.details
  return plan?.type==='cli' && plan.revision===revision && d?.providerKind==='github-pypi'
    && d.repository?.toLowerCase()==='https://github.com/genomoncology/biomcp'
    && d.packageName==='who-vaccines-and-apis-spike' && d.version==='0.1.0'
    && commands.has(d.bin) && d.bin===d.entrypoint && d.subpath===directory
    && d.sourceManifest===manifest && d.sourceEvidence?.[manifest]==='ef984dae536a84463ff2b886351c5c3bb41a53c3dbc2e8383578001d703f4e08'
    && plan.resolvedSource?.toLowerCase()===`github:genomoncology/biomcp?path=${encodeURIComponent(directory)}&bin=${d.bin}#${revision}`.toLowerCase()
}

export function isLegacyBiomcpWhoPlan(plan) {
  return isBiomcpWhoPlan(plan) && plan.details.sourceBuildPolicy===undefined
}

export function isReviewedBiomcpWhoPlan(plan) {
  return isBiomcpWhoPlan(plan) && plan.details.sourceBuildPolicy===biomcpWhoRevision
    && plan.verification==='catalog-reviewed' && plan.requiresAllowUnreviewed===false
}

async function readArtifact(provider,path,maximum) {
  const file=guardPath(join(provider,path),provider)
  const info=await lstat(file)
  assert(info.isFile() && info.size<=maximum,'Invalid BioMCP WHO runtime file')
  return readFile(file)
}

export async function verifyBiomcpWhoArtifacts(plan) {
  if (plan.details.sourceBuildPolicy!==biomcpWhoRevision) return
  assert(isReviewedBiomcpWhoPlan(plan),'Expected the reviewed BioMCP WHO console entry point')
  const provider=plan.details.providerPath
  const native=await readComponentReceipt(join(provider,'dsh-med-receipt.json'),provider)
  const bytes=await readArtifact(provider,receipt,16*1024)
  const record=JSON.parse(bytes)
  assert(native.revision===revision && native.packageName===plan.details.packageName && native.entrypoint===plan.details.entrypoint
    && native.dependencyContractProof?.adaptationLedger?.some(row=>row.path===receipt && row.sha256===digest(bytes))
    && record.schemaVersion===1 && record.policy===biomcpWhoRevision && record.revision===revision
    && Array.isArray(record.files) && record.files.length===expected.length,'BioMCP WHO adaptation receipt differs from the native installation')
  for (const [index,[name,sha256]] of expected.entries()) {
    const file=record.files[index]
    assert(typeof file?.path==='string' && /^venv\/(?:Lib|lib\/python3\.\d+)\/site-packages\/who_vaccines_apis\/[a-z]+\.py$/.test(file.path)
      && file.path.endsWith('/'+name) && file.sha256===sha256,'Unexpected BioMCP WHO runtime file')
    assert(digest(await readArtifact(provider,file.path,128*1024))===sha256,'BioMCP WHO implementation differs from the reviewed bytes')
  }
}
