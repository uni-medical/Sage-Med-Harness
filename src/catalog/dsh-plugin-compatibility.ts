// LOCKED: false
import { createHash } from 'node:crypto'

export function requiresReviewedPluginManifest(repository: string, revision: string): boolean {
  return repository.toLowerCase() === 'https://github.com/omdsh-dev/dsh-deep-research'
    && revision === 'c0b329e02cd0195f810a7c3608cb58701a7fe0f1'
}

/** This source requests stable 0.0.1 peers, while the corresponding published
 * artifacts are 0.0.1-rc.1. Preserve the source facts; adapt only the verified
 * local installation copy and record both manifest hashes in its receipt. */
export function reviewedPluginManifest(repository: string, revision: string, original: string): string {
  if (!requiresReviewedPluginManifest(repository, revision)) return original
  if (createHash('sha256').update(original).digest('hex') !== 'fc971b62f49f121baf213cd8fe5e7f22ce02da683597dbc42f54a7d706c26a36') {
    throw new Error('reviewed DeepResearch manifest differs from its pinned source')
  }
  const manifest = JSON.parse(original) as { name: string; version: string; peerDependencies: Record<string, string> }
  if (manifest.name !== '@dsh-external/dsh-deep-research' || manifest.version !== '0.1.0') throw new Error('reviewed DeepResearch package identity differs')
  for (const name of ['@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-workflow']) {
    if (manifest.peerDependencies[name] !== '^0.0.1') throw new Error('reviewed DeepResearch peer declaration differs')
    manifest.peerDependencies[name] = '0.0.1-rc.1'
  }
  return JSON.stringify(manifest, null, 2) + '\n'
}
