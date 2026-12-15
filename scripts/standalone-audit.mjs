// Check the actual standalone bytes before publishing and again after smoke
// extraction. Report the member name only, never excerpts from a possible key.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { buffer } from 'node:stream/consumers'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'
import yauzl from 'yauzl'
import { filesUnder } from './release-staging.mjs'

const unexpected = /(?:^|\/)(?:\.git[^/]*|\.env(?:\.[^/]*)?|\.npmrc|\.dsh|\.codex|\.DS_Store|\.idea|\.vscode|sessions?|credentials?|secrets?|profiles?|runs|logs?|coverage|__tests__|fixtures?|tests?|test[-.][^/]+\.[cm]?[jt]s|__pycache__|\.cache|backups?)(?:\/|$)|\.(?:bak|log|tmp|orig|pyc|pem|key|sqlite|sqlite3|db|map|d\.[cm]?ts|(?:test|spec)\.[cm]?[jt]s)$/i
const privatePath = /(?:\b[a-z]:[\\/]+(?:users|work|workspace|projects|temp|builds?)[\\/]+|\/(?:Users|home)\/[\w.-]+\/|\/mnt\/disks\/|[\\/]AppData[\\/]+(?:Local|Roaming)[\\/]+|[\\/]qa-home[\\/]+|codex:\/\/threads\/|wxid_[a-z0-9]{8,})/i
const secret = /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----|\b(?:sk-[a-zA-Z0-9_-]{25,}|gh[pousr]_[a-zA-Z0-9]{26,}|github_pat_[a-zA-Z0-9_]{35,}|npm_[a-zA-Z0-9]{34,}|AKIA[A-Z0-9]{16}|AIza[a-zA-Z0-9_-]{35}|xox[baprs]-[\w-]{25,})\b|_authToken\s*=\s*[\w.-]{12,}/
const maxMember = 128 * 1024 * 1024

export function checkReleaseText(name, text) {
  assert(!privatePath.test(text), 'Local build or user path in ' + name)
  assert(!secret.test(text), 'Possible credential in ' + name)
}

export async function checkReleaseTree(root) {
  const names = await filesUnder(root)
  const members = new Set(names)
  for (const name of names.filter(n => n === 'README.md' || (n.startsWith('docs/') && n.endsWith('.md')))) {
    const doc = await readFile(path.join(root, name), 'utf8')
    for (const [, link] of doc.matchAll(/\]\(([^)]+)\)/g)) {
      const [file] = link.split('#')
      if (!file || /^https?:\/\//i.test(file)) continue
      assert(members.has(path.posix.join(path.posix.dirname(name), file)), 'Missing local link target in ' + name)
    }
  }
  let remaining = 768 * 1024 * 1024
  async function inspect(name, bytes, depth) {
    assert(depth < 4 && bytes.length <= maxMember, 'Unexpected nested archive or file size')
    remaining -= bytes.length
    assert(remaining >= 0, 'Standalone inspection size limit exceeded')
    // yaml/dist/test-events.js is a runtime module exported by yaml.
    assert(!unexpected.test(name) || name === 'runtime/dsh-med/node_modules/yaml/dist/test-events.js', 'Unexpected development or private file: ' + name)
    if (name.endsWith('.gz')) {
      return inspect(name.slice(0, -3), gunzipSync(bytes, {maxOutputLength: maxMember}), depth + 1)
    }
    if (name.endsWith('.zip')) {
      const zip = await yauzl.fromBufferPromise(bytes, {strictFileNames: true})
      try {
        for await (const entry of zip.eachEntry()) {
          if (entry.fileName.endsWith('/')) continue
          assert(entry.uncompressedSize <= Math.min(remaining, maxMember), 'Oversized nested member')
          await inspect(name + '/' + entry.fileName, await buffer(await zip.openReadStreamPromise(entry)), depth + 1)
        }
      } finally { zip.close() }
      return
    }
    checkReleaseText(name, bytes.toString('utf8'))
  }
  for (const name of names) await inspect(name, await readFile(path.join(root, name)), 0)
  return names
}
