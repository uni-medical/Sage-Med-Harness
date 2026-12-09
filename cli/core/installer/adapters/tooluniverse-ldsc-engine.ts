import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { boundedBody } from '../../shared/http-body.js'
import { stableJson } from '../../shared/stable-json.js'

const revision = '6c673952cee74bd5c57aef1555a03b1c015399a0'
const sourceUrl = 'https://raw.githubusercontent.com/CBIIT/ldsc/' + revision + '/'
export const toolUniverseLdscEngineDirectory = 'ldsc-engine'
export const toolUniverseLdscEngineManifestName = 'sagemed-source.json'

const files: Record<string, { source: string; installed?: string }> = {
  'LICENSE': { source: 'd62f065830aa3739cc031156b9690805c7b2e811b4a178c8b4acd8725d561c94' },
  'ldsc.py': { source: '4236e817b1c7443131a9f078390072c38bee85112e891c29351e3e7d663b8a25' },
  'ldscore/__init__.py': { source: '2e94cea154085cf70658e7fbe7257687bcf27da783a57dfd886f532eb23c21b6' },
  'ldscore/irwls.py': { source: 'e0a8e7712b4cd3958c96cb37b464675dc591926aeadbc8ac1c62dd6aef153867' },
  'ldscore/jackknife.py': { source: 'e41eaa7126f422ab7dccb6669efa112e658a1ea6f9d5b4522bf9daafe990bc0c' },
  'ldscore/ldsc_utils.py': { source: 'c45145b031478e5cd374cde281803117f72044a74d61a0a75d01b37da9f27e59' },
  'ldscore/ldsc_utils_local.py': { source: 'cc8feb1c4018342a3da142ef149cad38133c88821214a6d96b6295de604e0322' },
  'ldscore/ldscore.py': { source: 'df98f324ca775ece05a6e8f93e0584c88bde9535c360fda6ff96bb7f475e726b' },
  'ldscore/parse.py': { source: '6135c9a287994669e472c49d109a2f8b302eab918f49c957ace2e9b53ca5f3bc', installed: '0d1b0ba115f98bab780258a8124285a5deb7468807c4c32d2c5f3dfd55c15853' },
  'ldscore/regressions.py': { source: '676625e556d94dae08c8b31c9426e84ee74acd6d8689f87f76d898a551ed010e', installed: '7894298b13d69bc9aaca1b4244311c02510299cdeffcd3925c021698a96630b1' },
  'ldscore/sumstats.py': { source: '56d1fc8b76b26ff0f93257610c5c2f20298f261747ae6d1ca07e139b0fd4936e', installed: 'a14301f0c2f8cd36e1b08c12435b78c722045ad91bad307c9b8bb6b3e991d918' },
}

const patches: Record<string, ReadonlyArray<readonly [string, string]>> = {
  'ldscore/parse.py': [
    ["                    df = pd.read_csv(f, sep=r'\\s+', na_values='.', **kwargs)",
      "                    kwargs['compression'] = None\n                    df = pd.read_csv(f, sep=r'\\s+', na_values='.', **kwargs)"],
  ],
  'ldscore/sumstats.py': [
    [".drop('SNP', 1)", ".drop(columns='SNP')"],
    ['traceback.format_exc(ex)', 'traceback.format_exc()'],
  ],
  'ldscore/regressions.py': [
    ['float(rg.jknife_est)', 'float(rg.jknife_est.item())'],
    ['float(rg.jknife_se)', 'float(rg.jknife_se.item())'],
    ['float(rg_ratio)', 'float(rg_ratio.item())'],
  ],
}

function digest(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

export const toolUniverseLdscEngineManifest = stableJson({
  repository: 'https://github.com/CBIIT/ldsc',
  revision,
  files: Object.fromEntries(Object.entries(files).map(([name, pin]) => [name, pin.installed ?? pin.source])),
})
export const toolUniverseLdscEngineManifestSha256 = digest(toolUniverseLdscEngineManifest)

export async function prepareToolUniverseLdscEngine(provider: string, fetcher: typeof fetch): Promise<void> {
  const root = join(provider, toolUniverseLdscEngineDirectory)
  await mkdir(root)
  await mkdir(join(root, 'ldscore'))
  const results = await Promise.allSettled(Object.entries(files).map(async ([name, pin]) => {
    const response = await fetcher(sourceUrl + name, { redirect: 'error', signal: AbortSignal.timeout(45_000) })
    if (!response.ok) throw new Error(`Could not download reviewed LDSC file ${name}: HTTP ${response.status}`)
    const bytes = await boundedBody(response, 256 * 1024, 'Reviewed LDSC source exceeds 256 KiB')
    if (digest(bytes) !== pin.source) throw new Error(`LDSC source differs from the reviewed file: ${name}`)
    let output: Uint8Array | string = bytes
    const edits = patches[name]
    if (edits !== undefined) {
      let text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      for (const [before, after] of edits) {
        const offset = text.indexOf(before)
        if (offset < 0 || text.indexOf(before, offset + before.length) !== -1) {
          throw new Error(`LDSC compatibility edit does not match the reviewed file: ${name}`)
        }
        text = text.slice(0, offset) + after + text.slice(offset + before.length)
      }
      output = text
    }
    if (digest(output) !== (pin.installed ?? pin.source)) throw new Error(`LDSC installation differs from reviewed content: ${name}`)
    await writeFile(join(root, ...name.split('/')), output, { flag: 'wx' })
  }))
  const failure = results.find(result => result.status === 'rejected')
  if (failure?.status === 'rejected') throw failure.reason
  await writeFile(join(root, toolUniverseLdscEngineManifestName), toolUniverseLdscEngineManifest, { flag: 'wx' })
}
