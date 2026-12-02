import { createHash } from 'node:crypto'

export interface ReviewedPythonSourceDependencyConflict {
  diagnostic: string
  sourceEvidence: Readonly<Record<string, string>>
}

const sourceEvidence = {
  'servers/mcp-deepcell/pyproject.toml': '629ee32585ace33793c72ab5839523f354b135b549cf879a301364c3b9606d26',
  'servers/mcp-deepcell/src/mcp_deepcell/server.py': 'e25bcbc892b4731a7ea97e0d34017b6230321675f6aef5ddaec81eaaf90e6645',
  'shared/pyproject.toml': '0be4a45dcb98d419666a2cb1b793bc341af6a1867fa6276c0f8976bc514d3ebf',
} as const

/** A fixed-source declaration conflict, independent of the host platform.
 * The server imports common.dry_run and common.transport from root/shared.
 * Neither dropping this closure nor ignoring its Requires-Python is valid. */
export function reviewedPythonSourceDependencyConflict(repository: string, revision: string, packageName: string, version: string, directory?: string): ReviewedPythonSourceDependencyConflict | undefined {
  const key = repository.replace(/^https:\/\/github\.com\//i, '').replace(/\.git$/, '').toLowerCase()
  if (key !== 'lynnlangit/precision-medicine-mcp'
      || revision !== '52394602b442f25808b5c6f96d7be1029d1cbf04'
      || packageName !== 'mcp-deepcell' || version !== '0.2.0'
      || directory !== 'servers/mcp-deepcell') return undefined
  return {
    diagnostic: 'source-python-dependency-conflict: mcp-deepcell requires Python >=3.10,<3.11; its required mcp-shared distribution at shared requires Python >=3.11. The fixed-source ranges have no intersection on any platform.',
    sourceEvidence,
  }
}

/** Read-only verification of the exact reviewed manifest/import bytes. */
export async function verifyReviewedPythonSourceDependencyConflict(policy: ReviewedPythonSourceDependencyConflict, readSource: (path: string) => Promise<string | Uint8Array | undefined>): Promise<void> {
  for (const [path, digest] of Object.entries(policy.sourceEvidence)) {
    const source = await readSource(path)
    if (source === undefined || createHash('sha256').update(source).digest('hex') !== digest) {
      throw new Error(`reviewed Python source dependency conflict differs from its fixed source: ${path}`)
    }
  }
}
