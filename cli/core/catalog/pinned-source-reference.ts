/** Encoded paths are accepted only as canonical pinned GitHub file references. */
export function canonicalPinnedSourceReference(value: string, repository: string, revision: string): boolean {
  const prefix = `${repository}/blob/${revision}/`
  if (!/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)
    || !/^[a-f0-9]{40}$/.test(revision) || !value.startsWith(prefix) || value.length > 511) return false
  const encoded = value.slice(prefix.length)
  if (!encoded || /[?#]/.test(encoded)) return false
  try {
    return encoded.split('/').every(segment => {
      const decoded = decodeURIComponent(segment)
      return !!decoded && decoded !== '.' && decoded !== '..' && decoded.trim() === decoded
        && !/[\\/:%?#\u0000-\u001f\u007f]/.test(decoded)
        && encodeURIComponent(decoded) === segment
    })
  } catch { return false }
}
