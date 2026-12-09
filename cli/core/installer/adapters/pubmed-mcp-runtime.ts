// LOCKED: false
import { createHash } from 'node:crypto'

export const PUBMED_MCP_PUBLIC = {
  repository: 'https://github.com/chrismannina/pubmed-mcp',
  revision: 'dc33e3c301aeafb817aea99825e1d74e9ae81f6f',
  packageName: 'pubmed-mcp-server',
  version: '1.0.0',
  entrypoint: 'pubmed-mcp',
  manifestSha256: 'b5a73e4046244b243718384393103caad966402fbd40afd0226e2436fc06e498',
  policy: 'pubmed-mcp-public-eutilities-v1',
  sdk: 'mcp==1.30.0',
  emailEnv: 'PUBMED_EMAIL',
  optionalKeyEnv: 'PUBMED_API_KEY',
  sourceFiles: {
    'src/main.py': '7d5ef2fe0c6725ea0756e03e728c2e9f666c2a4adf5f357dca05635c4d0aa62e',
    'src/pubmed_client.py': 'c8146ab92b83dbc08cb70996dafc593a189f278ebe7fccb955784aa725216f42',
    'src/utils.py': 'd7fbd6c5b291d8a8bbc3b4b86867f7011c36e7ca627028a4c74c501fba8f2f49',
  },
  adaptedFiles: {
    'src/main.py': '2861295e56878eb74820bedd5387453e33764b0be98f9c63592503803da033f3',
    'src/pubmed_client.py': '3a1ea1e8bece3acb726836cab319ad577e1768a302fd79e89ed57f37b54d67d9',
    'src/utils.py': '4ea4b751976874d0db80fd5a201e7738ca18e193f383678f55064af34fae3075',
  },
} as const

export function isFixedPubmedMcpSource(repository?: string, revision?: string, packageName?: string): boolean {
  const source = PUBMED_MCP_PUBLIC
  return repository?.toLowerCase() === source.repository && revision === source.revision && packageName === source.packageName
}

export function isReviewedPubmedMcpPublicLaunch(details: {
  providerKind?: string; repository?: string; revision?: string; packageName?: string; version?: string; entrypoint?: string;
  sourceManifest?: string; sourceEvidence?: Record<string, string>; sourceBuildPolicy?: string; pythonRequirements?: string[];
}): boolean {
  const source = PUBMED_MCP_PUBLIC
  return details.providerKind === 'github-pypi' && isFixedPubmedMcpSource(details.repository, details.revision, details.packageName)
    && details.version === source.version && details.entrypoint === source.entrypoint
    && details.sourceManifest === 'pyproject.toml' && details.sourceEvidence?.['pyproject.toml'] === source.manifestSha256
    && details.sourceBuildPolicy === source.policy && details.pythonRequirements?.includes(source.sdk) === true
}

const mainConfiguration = `    api_key = os.getenv("PUBMED_API_KEY")
    email = os.getenv("PUBMED_EMAIL")

    if not api_key:
        logger.error("PUBMED_API_KEY environment variable is required")
        print("Error: PUBMED_API_KEY environment variable is required")
        print("Please set PUBMED_API_KEY in your environment or .env file")
        sys.exit(1)

    if not email:
        logger.error("PUBMED_EMAIL environment variable is required")
        print("Error: PUBMED_EMAIL environment variable is required")
        print("Please set PUBMED_EMAIL in your environment or .env file")
        sys.exit(1)`
const publicConfiguration = `    api_key = os.getenv("PUBMED_API_KEY", "").strip()
    email = os.getenv("PUBMED_EMAIL", "").strip()

    if not email:
        raise ValueError("Set PUBMED_EMAIL to your E-utilities contact address")`

const rateLimiter = `class RateLimiter:
    """Space requests evenly across concurrent calls to this client."""

    def __init__(self, rate: float = 3.0) -> None:
        self.interval = 1.0 / rate
        self.next_request = 0.0
        self.lock = asyncio.Lock()

    async def acquire(self) -> None:
        async with self.lock:
            delay = self.next_request - time.monotonic()
            if delay > 0:
                await asyncio.sleep(delay)
            self.next_request = time.monotonic() + self.interval

`

type SourcePath = keyof typeof PUBMED_MCP_PUBLIC.sourceFiles

/** Adapt only the reviewed source files. E-utilities supports contact-only requests at up to three per second. */
export function adaptPubmedMcpPublicSource(path: SourcePath, original: string): string {
  const sha = (text: string) => createHash('sha256').update(text).digest('hex')
  if (sha(original) !== PUBMED_MCP_PUBLIC.sourceFiles[path]) throw new Error('Fixed PubMed MCP source bytes changed')
  switch (path) {
    case 'src/main.py':
      return original.replace(mainConfiguration, publicConfiguration)
        .replace('logging.basicConfig(', 'logging.getLogger("httpx").setLevel(logging.WARNING)\nlogging.basicConfig(')
    case 'src/pubmed_client.py':
      return original.replace('import logging', 'import math\nimport logging')
        .replace('        self.rate_limiter = RateLimiter(rate_limit)', `        if not math.isfinite(rate_limit) or rate_limit <= 0:
            raise ValueError("RATE_LIMIT must be a finite positive number")
        self.rate_limiter = RateLimiter(rate_limit if api_key else min(rate_limit, 3.0))`)
        .replace('            "api_key": self.api_key,\n', '')
        .replace('        return params\n', '        if self.api_key:\n            params["api_key"] = self.api_key\n        return params\n')
        .replace(`        response = await self.client.get(url, params=params)
        response.raise_for_status()`, `        try:
            response = await self.client.get(url, params=params)
            response.raise_for_status()
        except httpx.HTTPStatusError as error:
            raise RuntimeError(f"PubMed returned HTTP {error.response.status_code}") from None
        except httpx.RequestError:
            raise RuntimeError("PubMed request failed") from None`)
    case 'src/utils.py':
      return original.slice(0, original.indexOf('class RateLimiter:')) + rateLimiter
        + original.slice(original.indexOf('\ndef rate_limited'))
  }
}
