/** DSH 0.1.5-rc.3 forwards pnpm through cmd.exe on Windows. Callers must
 * first prove that this absolute local source belongs to the selected home. */
export function dshPluginLocalSourceArgument(source: string, platform: NodeJS.Platform = process.platform, mode: 'link' | 'package' = 'link'): string {
  const specifier = mode === 'package' ? 'file:' + source : source
  if (platform !== 'win32') return specifier
  if (!/^[A-Za-z]:[\\/]/.test(source)
      || ![...source.slice(3)].every(character => /^[\p{L}\p{M}\p{N} _./\\()@+,=\-\[\]{}]$/u.test(character))) {
    throw new Error('Windows DSH plugin local source requires a controlled absolute drive path without shell metacharacters')
  }
  return '"' + specifier + '"'
}
