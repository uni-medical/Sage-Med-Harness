// Only standard OS/runtime controls are forwarded to provider processes.
// Application credentials continue to require an explicit configuration path.
const ALLOWED = new Set(['PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'SYSTEMDRIVE', 'OS', 'USERNAME', 'USERDOMAIN', 'COMPUTERNAME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'NO_COLOR', 'FORCE_COLOR', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'PIP_CACHE_DIR', 'CARGO_TARGET_DIR', 'CARGO_HOME', 'RUSTUP_HOME', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'])
const WINDOWS_PROGRAM_DIRECTORIES = new Set(['PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432'])

export function providerProcessEnvironment(source: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  // Node selects the first lexicographic key when explicit Windows env has
  // case variants. Preserve that choice and emit a single canonical key.
  const keys = platform === 'win32' ? Object.keys(source).sort() : Object.keys(source)
  for (const key of keys) {
    const value = source[key]
    if (value === undefined) continue
    const canonical = key.toUpperCase()
    if (!ALLOWED.has(canonical) && !(platform === 'win32' && WINDOWS_PROGRAM_DIRECTORIES.has(canonical))) continue
    const outputKey = platform === 'win32' ? canonical : key
    if (platform !== 'win32' || !Object.hasOwn(env, outputKey)) env[outputKey] = value
  }
  const sourceControl = (canonical: string): string | undefined => {
    const key = platform === 'win32' ? keys.find(key => key.toUpperCase() === canonical) : canonical
    return key === undefined ? undefined : source[key]
  }
  if (sourceControl('GIT_CONFIG_NOSYSTEM') === '1') env.GIT_CONFIG_NOSYSTEM = '1'
  // Fixed controls, never caller-supplied credentials.
  // Public pinned fetches must never block on interactive terminal or Windows Git Credential Manager GUI/OAuth prompts.
  env.GIT_TERMINAL_PROMPT = '0'
  env.GCM_INTERACTIVE = 'never'
  env.GCM_GUI_PROMPT = 'false'
  env.GIT_ASKPASS = ''
  env.SSH_ASKPASS = ''
  env.GIT_CONFIG_COUNT = '1'
  env.GIT_CONFIG_KEY_0 = 'credential.helper'
  env.GIT_CONFIG_VALUE_0 = ''
  env.PYTHONIOENCODING = 'utf-8'
  env.PYTHONUTF8 = '1'
  env.PYTHONDONTWRITEBYTECODE = '1'
  return env
}

// DSH includes both ::1 and [::1] for Node transports. HTTPX expects a bare
// IPv6 literal in NO_PROXY. Keep host bypasses, ports and proxy URLs intact.
const bracketedNoProxyHost = /(^|,)([ \t]*)\[([a-f\d:.]*:[a-f\d:.]+)\]([ \t]*)(?=,|$)/gi
const bareNoProxyHost = '$1$2$3$4'

export function pythonProviderEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = providerProcessEnvironment(source)
  for (const key of ['NO_PROXY', 'no_proxy']) {
    if (env[key] !== undefined) env[key] = env[key].replace(bracketedNoProxyHost, bareNoProxyHost)
  }
  return env
}

// Resolve the launch environment again when DSH loads the saved MCP declaration.
export function pythonNoProxyExpression(key: 'NO_PROXY' | 'no_proxy'): string {
  const fallback = key === 'NO_PROXY' ? 'no_proxy' : 'NO_PROXY'
  return `(process.env.${key} ?? process.env.${fallback} ?? "").replace(${bracketedNoProxyHost}, ${JSON.stringify(bareNoProxyHost)})`
}
