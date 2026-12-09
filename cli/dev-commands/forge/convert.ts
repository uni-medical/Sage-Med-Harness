import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { basename, extname, join, resolve } from 'node:path'
import { githubReleaseApiUrl, resolveGithubRelease } from '../../core/installer/engine/github-release.js'
import { stableJson } from '../../core/shared/stable-json.js'
import type { VerificationReport } from './types.js'
import { reportPassed, verifyBundle } from './verify.js'
import { writeBundle } from './writer.js'

const MAX_RELEASE_BYTES = 2 * 1024 * 1024
const RELEASE_TIMEOUT_MS = 30_000

async function emptyOutput(path: string): Promise<void> {
  await mkdir(path, { recursive: true })
  if ((await readdir(path)).length > 0) throw new Error(`output directory is not empty: ${path}`)
}

async function fetchRelease(url: string): Promise<unknown> {
  const response = await fetch(url, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'biomed-forge',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    redirect: 'error',
    signal: AbortSignal.timeout(RELEASE_TIMEOUT_MS),
  })
  if (!response.ok) throw new Error(`GitHub Release request failed with HTTP ${response.status}`)
  if (response.body === null) throw new Error('GitHub Release response has no body')
  const declaredLength = response.headers.get('content-length')
  if (declaredLength !== null && Number(declaredLength) > MAX_RELEASE_BYTES) throw new Error('GitHub Release response exceeds 2 MiB')
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of response.body) {
    total += chunk.byteLength
    if (total > MAX_RELEASE_BYTES) throw new Error('GitHub Release response exceeds 2 MiB')
    chunks.push(Buffer.from(chunk))
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
  } catch (error) {
    throw new Error(`GitHub Release response is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** Default output directory derived from the recipe filename. */
export function defaultGithubOutput(recipePath: string): string {
  const filename = basename(recipePath)
  const stem = basename(filename, extname(filename))
  return resolve('out', stem)
}

/** Fetch or replay one release, build its Bundle, and run the requested verification layers. */
export async function convertGithubRelease(options: {
  recipePath: string
  outputDirectory: string
  releasePath?: string
  install: boolean
}): Promise<{ bundle: string; report: VerificationReport }> {
  const output = resolve(options.outputDirectory)
  await emptyOutput(output)
  const recipe = JSON.parse(await readFile(resolve(options.recipePath), 'utf8')) as unknown
  const release = options.releasePath === undefined
    ? await fetchRelease(githubReleaseApiUrl(recipe))
    : JSON.parse(await readFile(resolve(options.releasePath), 'utf8')) as unknown
  const resolved = resolveGithubRelease(recipe, release)
  await writeFile(join(output, 'release.json'), stableJson(release))
  await writeFile(join(output, 'release-source.json'), stableJson(resolved.source))
  await writeFile(join(output, 'forge.json'), stableJson(resolved.spec))
  const bundle = join(output, 'bundle')
  await writeBundle(resolved.spec, output, bundle)
  const verification = { install: options.install, runtime: options.install }
  const report = await verifyBundle(bundle, verification)
  if (!reportPassed(report, verification)) throw new Error(`generated Bundle verification failed: ${report.install.error ?? report.runtime.error ?? report.artifact.error ?? 'unknown error'}`)
  return { bundle, report }
}
