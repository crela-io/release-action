// Packs a build folder into a ZIP file without changing any file.
//
// Written by hand on purpose: the action has no dependencies, so there is nothing to install,
// nothing to audit and nothing that could change a build on its way to Crela. The archive holds
// every file of the folder with its relative path and its exact bytes (deflate is lossless).
// No file of the build is skipped, renamed or rewritten; the only additions are the lockfiles under
// crela-sbom/ (lockfiles.mjs), which Crela splits off for the review.

import { createReadStream, createWriteStream } from 'node:fs'
import { lstat, open, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { crc32, createDeflateRaw } from 'node:zlib'
import { once } from 'node:events'

const UINT32_MAX = 0xffffffff
const MAX_ENTRIES = 0xffff
// Larger than the stream defaults (64 KB read, 16 KB deflate): fewer hops for builds of hundreds of MB.
const CHUNK = 1024 * 1024

/** MS-DOS date and time of a file's modification time (ZIP has no other clock). */
function dosDateTime(/** @type {Date} */ date) {
  const year = Math.max(1980, date.getFullYear())
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  }
}

/**
 * @typedef {{ rel: string, abs: string, size: number, mode: number, mtime: Date }} BuildFile
 */

/**
 * Every file below `dir`, sorted by path so the same folder always gives the same archive.
 * Symbolic links are refused: following one would put content into the archive that is not
 * in the folder, skipping one would drop a file.
 *
 * @param {string} dir
 * @returns {Promise<BuildFile[]>}
 */
export async function listBuildFiles(dir) {
  /** @type {BuildFile[]} */
  const files = []
  /** @param {string} current @param {string} prefix */
  async function walk(current, prefix) {
    const entries = await readdir(current, { withFileTypes: true })
    /** @type {{ rel: string, abs: string }[]} */
    const found = []
    for (const entry of entries) {
      const abs = join(current, entry.name)
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isSymbolicLink()) {
        throw new Error(`"${rel}" is a symbolic link. The action uploads the folder exactly as it is and cannot keep links. Replace the link with the file itself, or create the ZIP yourself and pass the .zip file as path.`)
      }
      if (entry.isDirectory()) await walk(abs, rel)
      else if (entry.isFile()) found.push({ rel, abs })
    }
    const stats = await Promise.all(found.map((f) => lstat(f.abs)))
    found.forEach((f, i) => files.push({ ...f, size: stats[i].size, mode: stats[i].mode, mtime: stats[i].mtime }))
  }
  await walk(dir, '')
  return files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
}

/**
 * Writes `files` into a new ZIP at `zipPath`.
 *
 * @param {BuildFile[]} files
 * @param {string} zipPath
 * @returns {Promise<{ zipBytes: number }>}
 */
export async function writeZip(files, zipPath) {
  if (files.length > MAX_ENTRIES) throw new Error(`The folder has ${files.length} files, a ZIP written by this action holds at most ${MAX_ENTRIES}.`)
  const out = createWriteStream(zipPath, { highWaterMark: CHUNK })
  /** @type {Error | null} */
  let outError = null
  out.on('error', (e) => { outError = e })
  const sink = {
    /** Bytes written so far: the offset of whatever is written next. */
    offset: 0,
    /** @param {Buffer} chunk */
    async write(chunk) {
      if (outError) throw outError
      this.offset += chunk.length
      if (!out.write(chunk)) await once(out, 'drain')
    },
  }
  try {
    const entries = await writeEntries(files, sink)
    out.end()
    await once(out, 'close')
    await patchLocalHeaders(zipPath, entries)
    return { zipBytes: sink.offset }
  } catch (e) {
    // Close the file before the caller removes the temp folder (Windows keeps open files locked).
    out.destroy()
    if (!out.closed) await once(out, 'close').catch(() => {})
    throw e
  }
}

/**
 * @typedef {{ name: Buffer, mode: number, size: number, crc: number, compressed: number, headerOffset: number, time: number, date: number }} Entry
 */

/**
 * Local headers and file data, then the central directory.
 *
 * @param {BuildFile[]} files
 * @param {{ offset: number, write(chunk: Buffer): Promise<void> }} sink
 * @returns {Promise<Entry[]>}
 */
async function writeEntries(files, sink) {
  // Unix permissions (the executable bit of a Linux build) only exist on Unix runners.
  const unix = process.platform !== 'win32'

  /** @type {Entry[]} */
  const entries = []
  for (const file of files) {
    if (file.size > UINT32_MAX) throw new Error(`"${file.rel}" is larger than 4 GB. Crela accepts at most 2 GB per data file and 500 MB per program.`)
    const name = Buffer.from(file.rel, 'utf8')
    const { time, date } = dosDateTime(file.mtime)
    const headerOffset = sink.offset

    // Local file header. CRC and sizes are not known before the file has been read, so they are
    // written as zero here and patched in afterwards; the central directory carries them as well.
    const header = Buffer.alloc(30)
    header.writeUInt32LE(0x04034b50, 0)
    header.writeUInt16LE(20, 4) // version needed: deflate
    header.writeUInt16LE(0x0800, 6) // file names are UTF-8
    header.writeUInt16LE(8, 8) // deflate
    header.writeUInt16LE(time, 10)
    header.writeUInt16LE(date, 12)
    header.writeUInt16LE(name.length, 26)
    await sink.write(header)
    await sink.write(name)

    let crc = 0
    let size = 0
    let compressed = 0
    const deflate = createDeflateRaw({ level: 6, chunkSize: CHUNK })
    const source = createReadStream(file.abs, { highWaterMark: CHUNK })
    source.on('data', (chunk) => {
      crc = crc32(chunk, crc)
      size += chunk.length
    })
    source.on('error', (e) => deflate.destroy(e))
    source.pipe(deflate)
    for await (const chunk of deflate) {
      compressed += chunk.length
      await sink.write(chunk)
    }
    if (compressed > UINT32_MAX || sink.offset > UINT32_MAX) throw new Error('The build is larger than 4 GB, Crela accepts at most 4 GB per ZIP.')
    entries.push({ name, mode: file.mode, size, crc, compressed, headerOffset, time, date })
  }

  const directoryOffset = sink.offset
  for (const e of entries) {
    const record = Buffer.alloc(46)
    record.writeUInt32LE(0x02014b50, 0)
    record.writeUInt16LE(unix ? (3 << 8) | 20 : 20, 4) // made by: Unix or MS-DOS
    record.writeUInt16LE(20, 6)
    record.writeUInt16LE(0x0800, 8)
    record.writeUInt16LE(8, 10)
    record.writeUInt16LE(e.time, 12)
    record.writeUInt16LE(e.date, 14)
    record.writeUInt32LE(e.crc, 16)
    record.writeUInt32LE(e.compressed, 20)
    record.writeUInt32LE(e.size, 24)
    record.writeUInt16LE(e.name.length, 28)
    record.writeUInt32LE(unix ? ((e.mode & 0xffff) << 16) >>> 0 : 0, 38)
    record.writeUInt32LE(e.headerOffset, 42)
    await sink.write(record)
    await sink.write(e.name)
  }
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(sink.offset - directoryOffset, 12)
  end.writeUInt32LE(directoryOffset, 16)
  await sink.write(end)
  return entries
}

/** Writes CRC and sizes into the local headers that were written before the data was known. */
async function patchLocalHeaders(/** @type {string} */ zipPath, /** @type {Entry[]} */ entries) {
  const handle = await open(zipPath, 'r+')
  try {
    for (const e of entries) {
      const patch = Buffer.alloc(12)
      patch.writeUInt32LE(e.crc, 0)
      patch.writeUInt32LE(e.compressed, 4)
      patch.writeUInt32LE(e.size, 8)
      await handle.write(patch, 0, 12, e.headerOffset + 14)
    }
  } finally {
    await handle.close()
  }
}
