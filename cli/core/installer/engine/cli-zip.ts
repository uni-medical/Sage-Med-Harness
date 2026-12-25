import { createWriteStream } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { openPromise, type Entry, type ZipFile } from 'yauzl'

interface AuditedEntry { entry: Entry; path: string; directory: boolean }

async function withAuditedZip<T>(file: string, strip: number, consume: (zip: ZipFile, entries: AuditedEntry[]) => Promise<T>,
  limits={entries:10_000,bytes:512*1024*1024}): Promise<T> {
  if (!Number.isInteger(strip) || strip < 0 || strip > 16) throw new Error('CLI archive stripComponents is invalid')
  const zip = await openPromise(file, { autoClose: false, validateEntrySizes: true, strictFileNames: true })
  try {
    const entries: AuditedEntry[] = []
    const paths = new Map<string, boolean>()
    let count = 0
    let bytes = 0
    let pathBytes = 0
    for await (const entry of zip.eachEntry()) {
      count += 1
      pathBytes += Buffer.byteLength(entry.fileName)
      if (count > limits.entries || entry.fileName.length > 1024 || pathBytes > 4 * 1024 * 1024) throw new Error('CLI archive metadata exceeds its safety limit')
      const type = (entry.externalFileAttributes >>> 16) & 0xf000
      if (type === 0xa000) throw new Error(`CLI archive contains a symbolic link: ${entry.fileName}`)
      if (![0, 0x4000, 0x8000].includes(type) || entry.isEncrypted() || ![0, 8].includes(entry.compressionMethod)) throw new Error(`CLI archive entry type is not allowed: ${entry.fileName}`)
      const directory = entry.fileName.endsWith('/')
      if ((type === 0x4000 && !directory) || (type === 0x8000 && directory)) throw new Error('CLI archive contains inconsistent directory metadata')
      const parts = entry.fileName.replace(/\/$/, '').split('/')
      if (/[\\:\0]/.test(entry.fileName) || parts.some(part => part === '' || part === '.' || part === '..' || (process.platform === 'win32' && (/[. ]$/.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))))) throw new Error(`CLI archive contains an unsafe path: ${entry.fileName}`)
      if (!Number.isSafeInteger(entry.uncompressedSize) || entry.uncompressedSize < 0) throw new Error('CLI archive entry has an invalid size')
      bytes += entry.uncompressedSize
      if (bytes > limits.bytes) throw new Error('CLI archive exceeds '+limits.bytes/(1024*1024)+' MiB after extraction')
      if (directory && entry.uncompressedSize !== 0) throw new Error('CLI archive directory contains file data')
      const path = parts.slice(strip).join('/')
      if (path === '') {
        if (!directory) throw new Error(`CLI archive file disappears after stripComponents: ${entry.fileName}`)
        continue
      }
      // Reject case collisions on all systems: the same archive must be portable to macOS/Windows.
      const key = path.toLowerCase()
      if (paths.has(key)) throw new Error(`CLI archive entries collide after extraction: ${path}`)
      paths.set(key, directory)
      entries.push({ entry, path, directory })
    }
    for (const key of paths.keys()) {
      const parts = key.split('/')
      for (let i = 1; i < parts.length; i += 1) if (paths.get(parts.slice(0, i).join('/')) === false) throw new Error('CLI archive file conflicts with a parent directory')
    }
    return await consume(zip, entries)
  } finally {
    zip.close()
  }
}

// Native wheels can contain thousands of headers. Apply the same path,
// collision and entry-type checks as CLI archives before handing them to pip.
export async function inspectWheelZip(file:string,largeRecorded=false) {
  return withAuditedZip(file,0,async (_zip,entries)=>{
    const metadata=entries.filter(e=>/^[^/]+\.dist-info\/METADATA$/.test(e.path))
    if (metadata.length!==1 || metadata[0]!.entry.uncompressedSize>1024*1024) throw Error('invalid wheel metadata')
    return entries.reduce((sum,item)=>sum+item.entry.uncompressedSize,0)
  },{entries:50_000,bytes:(largeRecorded ? 8 : 1)*1024**3})
}

export async function inspectCliZip(file: string, strip: number): Promise<Array<{ path: string; executable: boolean }>> {
  return await withAuditedZip(file, strip, async (_zip, entries) => entries.filter(item => !item.directory).map(item => ({ path: item.path, executable: (((item.entry.externalFileAttributes >>> 16) & 0o111) !== 0) || /\.exe$/i.test(item.path) })))
}

export async function extractCliZip(file: string, destination: string, entrypoint: string, strip: number): Promise<void> {
  await withAuditedZip(file, strip, async (zip, entries) => {
    if (!entries.some(item => !item.directory && item.path === entrypoint)) throw new Error(`CLI archive does not contain entrypoint ${entrypoint}`)
    for (const item of entries) {
      const target = resolve(destination, ...item.path.split('/'))
      if (item.directory) await mkdir(target, { recursive: true })
      else {
        await mkdir(dirname(target), { recursive: true })
        await pipeline(await zip.openReadStreamPromise(item.entry), createWriteStream(target, { flags: 'wx', mode: 0o600 }))
      }
    }
  })
}
