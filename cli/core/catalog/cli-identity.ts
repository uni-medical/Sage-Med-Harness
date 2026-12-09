// LOCKED: false

export interface CliImplementationIdentity {
  packageName: string
  version: string
  command: string
  directory?: string
  distributionKind?: string
}

/** A command name alone cannot bind an Inventory unit to a reviewed executable. */
export function cliSpecifierMatchesImplementation(specifier: string, expected: CliImplementationIdentity): boolean {
  const registry = /^(npm|pypi):(.+)@([^?]+)(?:\?(.+))?$/.exec(specifier)
  if (registry !== null) {
    const [, kind, name, version, query] = registry
    const normalize = (value: string): string => kind === 'pypi' ? value.toLowerCase().replace(/[-_.]+/g, '-') : value
    const declaredKind = expected.distributionKind ?? ''
    if ((/npm/.test(declaredKind) && kind !== 'npm') || (/python|pypi/.test(declaredKind) && kind !== 'pypi')) return false
    const args = new URLSearchParams(query)
    const commandKey = kind === 'pypi' ? 'entrypoint' : 'bin'
    return normalize(name!) === normalize(expected.packageName) && version === expected.version
      && args.getAll(commandKey).length === 1 && args.get(commandKey) === expected.command
  }
  const source = /^github:[^?#]+(?:\?([^#]+))?#[a-f0-9]{40}$/.exec(specifier)
  if (source !== null) {
    const args = new URLSearchParams(source[1])
    return args.getAll('bin').length === 1 && args.get('bin') === expected.command
      && (args.get('path') ?? '.') === (expected.directory ?? '.')
  }
  // Binary/release identities are checked by their existing exact catalog IDs.
  // They cannot be selected by an implementation fallback.
  return false
}
