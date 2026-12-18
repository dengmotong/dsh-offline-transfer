import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { TransferError, ensureDir, isWithin } from './util.js'

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    }
    table[index] = value >>> 0
  }
  return table
})()

function crc32Update(crc, buffer) {
  let value = (crc ^ 0xffffffff) >>> 0
  for (let index = 0; index < buffer.length; index += 1) {
    value = CRC_TABLE[(value ^ buffer[index]) & 0xff] ^ (value >>> 8)
  }
  return (value ^ 0xffffffff) >>> 0
}

function crc32(buffer) {
  return crc32Update(0, buffer)
}

function dosDateTime(date) {
  const year = Math.min(2107, Math.max(1980, date.getFullYear()))
  const month = Math.min(12, Math.max(1, date.getMonth() + 1))
  const day = Math.min(31, Math.max(1, date.getDate()))
  const hours = Math.min(23, Math.max(0, date.getHours()))
  const minutes = Math.min(59, Math.max(0, date.getMinutes()))
  const seconds = Math.min(59, Math.max(0, date.getSeconds()))
  return {
    date: ((year - 1980) << 9) | (month << 5) | day,
    time: (hours << 11) | (minutes << 5) | Math.floor(seconds / 2),
  }
}

function collectEntries(sourceDir, prefix = '') {
  const entries = []
  const visitedDirectories = new Set()
  const walk = (absoluteDir, relativeDir) => {
    const real = fs.realpathSync(absoluteDir)
    if (visitedDirectories.has(real)) return
    visitedDirectories.add(real)
    const items = fs.readdirSync(absoluteDir, { withFileTypes: true })
      .sort((left, right) => left.name.localeCompare(right.name))
    for (const item of items) {
      const absolute = path.join(absoluteDir, item.name)
      const relative = relativeDir ? `${relativeDir}/${item.name}` : item.name
      let stat
      try {
        stat = fs.lstatSync(absolute)
      } catch {
        continue
      }
      if (stat.isSymbolicLink()) continue
      if (stat.isDirectory()) {
        const name = `${prefix}${relative}/`
        entries.push({ kind: 'directory', name, mtime: stat.mtime })
        walk(absolute, relative)
      } else if (stat.isFile()) {
        entries.push({ kind: 'file', name: `${prefix}${relative}`, absolute, mtime: stat.mtime })
      }
    }
  }
  if (prefix !== '' && !prefix.endsWith('/')) prefix = `${prefix}/`
  walk(sourceDir, '')
  return entries
}

/**
 * Build a standard ZIP archive from a directory tree. Entries are UTF-8 names,
 * files use deflate (or store when deflate would be larger). No ZIP64 is
 * emitted; archives beyond the classic ZIP limits are rejected.
 */
export function zipDirectory(sourceDir, zipPath, options = {}) {
  const prefix = options.prefix ?? ''
  const streamStoreThreshold = options.streamStoreThreshold ?? 8 * 1024 * 1024
  const entries = collectEntries(sourceDir, prefix)
  if (entries.length > 0xffff) throw new TransferError('文件数量超出经典 ZIP 格式上限', { code: 'zip-too-large' })
  fs.mkdirSync(path.dirname(zipPath), { recursive: true })
  const fd = fs.openSync(zipPath, 'w')
  const central = []
  let offset = 0
  try {
    const write = (buffer) => {
      fs.writeSync(fd, buffer)
      offset += buffer.length
    }
    for (const entry of entries) {
      const nameBuffer = Buffer.from(entry.name, 'utf8')
      const stamp = dosDateTime(entry.mtime)
      if (entry.kind === 'directory') {
        const localHeader = Buffer.alloc(30)
        localHeader.writeUInt32LE(0x04034b50, 0)
        localHeader.writeUInt16LE(20, 4)
        localHeader.writeUInt16LE(0x0800, 6)
        localHeader.writeUInt16LE(0, 8)
        localHeader.writeUInt16LE(stamp.time, 10)
        localHeader.writeUInt16LE(stamp.date, 12)
        localHeader.writeUInt32LE(0, 14)
        localHeader.writeUInt32LE(0, 18)
        localHeader.writeUInt32LE(0, 22)
        localHeader.writeUInt16LE(nameBuffer.length, 26)
        localHeader.writeUInt16LE(0, 28)
        const headerOffset = offset
        write(localHeader)
        write(nameBuffer)
        central.push({ nameBuffer, method: 0, crc: 0, compressedSize: 0, size: 0, stamp, headerOffset, directory: true })
        continue
      }
      const fileStat = fs.statSync(entry.absolute)
      if (fileStat.size > 0xffffffff) throw new TransferError(`文件过大，无法写入 ZIP：${entry.name}`, { code: 'zip-too-large' })
      if (fileStat.size > streamStoreThreshold) {
        // Large binaries are usually already compressed; stream them as stored
        // entries so a multi-gigabyte wheel never has to fit in memory.
        const inputFd = fs.openSync(entry.absolute, 'r')
        let crc = 0
        try {
          const buffer = Buffer.alloc(1024 * 1024)
          let position = 0
          while (position < fileStat.size) {
            const read = fs.readSync(inputFd, buffer, 0, buffer.length, position)
            if (read <= 0) break
            crc = crc32Update(crc, buffer.subarray(0, read))
            position += read
          }
        } finally {
          fs.closeSync(inputFd)
        }
        const localHeader = Buffer.alloc(30)
        localHeader.writeUInt32LE(0x04034b50, 0)
        localHeader.writeUInt16LE(20, 4)
        localHeader.writeUInt16LE(0x0800, 6)
        localHeader.writeUInt16LE(0, 8)
        localHeader.writeUInt16LE(stamp.time, 10)
        localHeader.writeUInt16LE(stamp.date, 12)
        localHeader.writeUInt32LE(crc, 14)
        localHeader.writeUInt32LE(fileStat.size, 18)
        localHeader.writeUInt32LE(fileStat.size, 22)
        localHeader.writeUInt16LE(nameBuffer.length, 26)
        localHeader.writeUInt16LE(0, 28)
        const headerOffset = offset
        write(localHeader)
        write(nameBuffer)
        const copyFd = fs.openSync(entry.absolute, 'r')
        try {
          const buffer = Buffer.alloc(1024 * 1024)
          let position = 0
          while (position < fileStat.size) {
            const read = fs.readSync(copyFd, buffer, 0, Math.min(buffer.length, fileStat.size - position), position)
            if (read <= 0) throw new TransferError(`读取文件失败：${entry.name}`, { code: 'read-failed' })
            fs.writeSync(fd, buffer, 0, read)
            offset += read
            position += read
          }
        } finally {
          fs.closeSync(copyFd)
        }
        central.push({
          nameBuffer,
          method: 0,
          crc,
          compressedSize: fileStat.size,
          size: fileStat.size,
          stamp,
          headerOffset,
          directory: false,
        })
        continue
      }
      const data = fs.readFileSync(entry.absolute)
      const crc = crc32(data)
      const deflated = zlib.deflateRawSync(data, { level: 6 })
      const method = deflated.length < data.length ? 8 : 0
      const payload = method === 8 ? deflated : data
      const localHeader = Buffer.alloc(30)
      localHeader.writeUInt32LE(0x04034b50, 0)
      localHeader.writeUInt16LE(20, 4)
      localHeader.writeUInt16LE(0x0800, 6)
      localHeader.writeUInt16LE(method, 8)
      localHeader.writeUInt16LE(stamp.time, 10)
      localHeader.writeUInt16LE(stamp.date, 12)
      localHeader.writeUInt32LE(crc, 14)
      localHeader.writeUInt32LE(payload.length, 18)
      localHeader.writeUInt32LE(data.length, 22)
      localHeader.writeUInt16LE(nameBuffer.length, 26)
      localHeader.writeUInt16LE(0, 28)
      const headerOffset = offset
      write(localHeader)
      write(nameBuffer)
      write(payload)
      central.push({
        nameBuffer,
        method,
        crc,
        compressedSize: payload.length,
        size: data.length,
        stamp,
        headerOffset,
        directory: false,
      })
    }
    const centralStart = offset
    for (const entry of central) {
      if (entry.size > 0xffffffff || entry.compressedSize > 0xffffffff || entry.headerOffset > 0xffffffff) {
        throw new TransferError('压缩包超出经典 ZIP 大小上限', { code: 'zip-too-large' })
      }
      const header = Buffer.alloc(46)
      header.writeUInt32LE(0x02014b50, 0)
      header.writeUInt16LE(20, 4)
      header.writeUInt16LE(20, 6)
      header.writeUInt16LE(0x0800, 8)
      header.writeUInt16LE(entry.method, 10)
      header.writeUInt16LE(entry.stamp.time, 12)
      header.writeUInt16LE(entry.stamp.date, 14)
      header.writeUInt32LE(entry.crc, 16)
      header.writeUInt32LE(entry.compressedSize, 20)
      header.writeUInt32LE(entry.size, 24)
      header.writeUInt16LE(entry.nameBuffer.length, 28)
      header.writeUInt16LE(0, 30)
      header.writeUInt16LE(0, 32)
      header.writeUInt16LE(0, 34)
      header.writeUInt16LE(0, 36)
      header.writeUInt32LE(entry.directory ? 0x41ed0010 : 0x81a40000, 38)
      header.writeUInt32LE(entry.headerOffset, 42)
      write(header)
      write(entry.nameBuffer)
    }
    const centralSize = offset - centralStart
    const end = Buffer.alloc(22)
    end.writeUInt32LE(0x06054b50, 0)
    end.writeUInt16LE(0, 4)
    end.writeUInt16LE(0, 6)
    end.writeUInt16LE(central.length, 8)
    end.writeUInt16LE(central.length, 10)
    end.writeUInt32LE(centralSize, 12)
    end.writeUInt32LE(centralStart, 16)
    end.writeUInt16LE(0, 20)
    write(end)
  } finally {
    fs.closeSync(fd)
  }
  const stat = fs.statSync(zipPath)
  return { bytes: stat.size, files: entries.filter((entry) => entry.kind === 'file').length }
}

function readExact(fd, size, position) {
  const buffer = Buffer.alloc(size)
  let offset = 0
  while (offset < size) {
    const read = fs.readSync(fd, buffer, offset, size - offset, position + offset)
    if (read <= 0) throw new TransferError('ZIP 文件被截断', { code: 'invalid-zip' })
    offset += read
  }
  return buffer
}

function findEndOfCentralDirectory(tail) {
  for (let index = tail.length - 22; index >= 0; index -= 1) {
    if (tail.readUInt32LE(index) !== 0x06054b50) continue
    const commentLength = tail.readUInt16LE(index + 20)
    if (index + 22 + commentLength <= tail.length) return index
  }
  return -1
}

function normalizeZipName(rawName, flags) {
  let name = rawName
  if (!(flags & 0x0800) && name.includes('\ufffd')) {
    try {
      name = new TextDecoder('gbk').decode(name)
    } catch {
      // Keep the UTF-8 interpretation with replacement characters.
    }
  }
  name = name.replace(/\\/g, '/')
  if (name.startsWith('__MACOSX/') || name.endsWith('/.DS_Store') || name === '.DS_Store') return null
  const directory = name.endsWith('/')
  if (directory) name = name.slice(0, -1)
  if (name === '' || name.length > 500) throw new TransferError('ZIP 条目名称无效', { code: 'invalid-zip' })
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) {
    throw new TransferError(`ZIP 包含绝对路径：${name.slice(0, 160)}`, { code: 'unsafe-zip' })
  }
  const segments = name.split('/')
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new TransferError(`ZIP 包含不安全的路径：${name.slice(0, 160)}`, { code: 'unsafe-zip' })
    }
    if (/[<>:"|?*\u0000-\u001f\u007f]/.test(segment) || /[. ]$/.test(segment)) {
      throw new TransferError(`ZIP 包含 Windows 不支持的名称：${name.slice(0, 160)}`, { code: 'unsafe-zip' })
    }
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment)) {
      throw new TransferError(`ZIP 包含 Windows 保留名称：${name.slice(0, 160)}`, { code: 'unsafe-zip' })
    }
  }
  return { name, directory }
}

/**
 * Safely extract a classic ZIP into an empty directory. Entry names are
 * validated for traversal, symlinks are rejected, and both declared size and
 * CRC are checked while streaming file contents to disk.
 */
export async function extractZip(zipPath, destDir, options = {}) {
  const maxEntries = options.maxEntries ?? 20_000
  const maxTotalBytes = options.maxTotalBytes ?? 4 * 1024 * 1024 * 1024
  const maxFileBytes = options.maxFileBytes ?? maxTotalBytes
  const stat = fs.statSync(zipPath)
  if (stat.size < 22) throw new TransferError('不是有效的 ZIP 文件', { code: 'invalid-zip' })
  const fd = fs.openSync(zipPath, 'r')
  const handles = []
  try {
    const tailLength = Math.min(stat.size, 65_557)
    const tail = readExact(fd, tailLength, stat.size - tailLength)
    const eocdIndex = findEndOfCentralDirectory(tail)
    if (eocdIndex < 0) throw new TransferError('不是有效的 ZIP 文件（找不到目录结尾）', { code: 'invalid-zip' })
    const eocd = tail.subarray(eocdIndex)
    const disk = eocd.readUInt16LE(4)
    const centralDisk = eocd.readUInt16LE(6)
    const entriesOnDisk = eocd.readUInt16LE(8)
    const totalEntries = eocd.readUInt16LE(10)
    const centralSize = eocd.readUInt32LE(12)
    const centralOffset = eocd.readUInt32LE(16)
    if (disk !== 0 || centralDisk !== 0 || entriesOnDisk !== totalEntries) {
      throw new TransferError('不支持分卷 ZIP', { code: 'unsupported-zip' })
    }
    if (totalEntries === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
      throw new TransferError('暂不支持 ZIP64 压缩包，请改用文件夹或经典 ZIP', { code: 'unsupported-zip' })
    }
    if (totalEntries > maxEntries) {
      throw new TransferError(`ZIP 内文件数量过多（${totalEntries} > ${maxEntries}）`, { code: 'zip-too-large' })
    }
    if (centralOffset + centralSize > stat.size) {
      throw new TransferError('ZIP 中央目录位置无效', { code: 'invalid-zip' })
    }
    const central = readExact(fd, centralSize, centralOffset)
    let pointer = 0
    let totalBytes = 0
    let extractedFiles = 0
    const seen = new Set()
    for (let index = 0; index < totalEntries; index += 1) {
      if (pointer + 46 > central.length) throw new TransferError('ZIP 中央目录损坏', { code: 'invalid-zip' })
      if (central.readUInt32LE(pointer) !== 0x02014b50) throw new TransferError('ZIP 中央目录损坏', { code: 'invalid-zip' })
      const flags = central.readUInt16LE(pointer + 8)
      const method = central.readUInt16LE(pointer + 10)
      const crc = central.readUInt32LE(pointer + 16)
      const compressedSize = central.readUInt32LE(pointer + 20)
      const size = central.readUInt32LE(pointer + 24)
      const nameLength = central.readUInt16LE(pointer + 28)
      const extraLength = central.readUInt16LE(pointer + 30)
      const commentLength = central.readUInt16LE(pointer + 32)
      const diskStart = central.readUInt16LE(pointer + 34)
      const externalAttrs = central.readUInt32LE(pointer + 38)
      const localOffset = central.readUInt32LE(pointer + 42)
      const recordLength = 46 + nameLength + extraLength + commentLength
      if (pointer + recordLength > central.length) throw new TransferError('ZIP 中央目录损坏', { code: 'invalid-zip' })
      const nameBytes = central.subarray(pointer + 46, pointer + 46 + nameLength)
      pointer += recordLength
      const rawName = new TextDecoder('utf-8', { fatal: false }).decode(nameBytes)
      const normalized = normalizeZipName(rawName, flags)
      if (normalized === null) continue
      const { name, directory } = normalized
      if (flags & 0x0001) throw new TransferError('不支持加密的 ZIP', { code: 'unsupported-zip' })
      if (diskStart !== 0) throw new TransferError('不支持分卷 ZIP', { code: 'unsupported-zip' })
      if (method !== 0 && method !== 8) {
        throw new TransferError(`不支持的 ZIP 压缩方式（${method}）：${name}`, { code: 'unsupported-zip' })
      }
      if (size === 0xffffffff || compressedSize === 0xffffffff || localOffset === 0xffffffff) {
        throw new TransferError('暂不支持 ZIP64 压缩包', { code: 'unsupported-zip' })
      }
      if (((externalAttrs >>> 16) & 0o170000) === 0o120000) {
        throw new TransferError(`ZIP 包含符号链接：${name}`, { code: 'unsafe-zip' })
      }
      if (seen.has(name)) throw new TransferError(`ZIP 包含重复条目：${name}`, { code: 'invalid-zip' })
      seen.add(name)
      const destination = path.resolve(destDir, ...name.split('/'))
      if (!isWithin(path.resolve(destDir), destination)) {
        throw new TransferError(`ZIP 条目逃出目标目录：${name}`, { code: 'unsafe-zip' })
      }
      if (directory) {
        ensureDir(destination)
        continue
      }
      if (size > maxFileBytes) {
        throw new TransferError(`ZIP 条目过大：${name}`, { code: 'zip-too-large' })
      }
      totalBytes += size
      if (totalBytes > maxTotalBytes) {
        throw new TransferError('ZIP 解压后的总大小超过限制', { code: 'zip-too-large' })
      }
      if (localOffset + 30 > stat.size) throw new TransferError('ZIP 条目位置无效', { code: 'invalid-zip' })
      const local = readExact(fd, 30, localOffset)
      if (local.readUInt32LE(0) !== 0x04034b50) throw new TransferError('ZIP 本地文件头损坏', { code: 'invalid-zip' })
      const localNameLength = local.readUInt16LE(26)
      const localExtraLength = local.readUInt16LE(28)
      const dataStart = localOffset + 30 + localNameLength + localExtraLength
      if (dataStart + compressedSize > stat.size) {
        throw new TransferError('ZIP 条目数据被截断', { code: 'invalid-zip' })
      }
      ensureDir(path.dirname(destination))
      if (compressedSize === 0 && size === 0) {
        if (crc !== 0) throw new TransferError(`ZIP 条目校验失败：${name}`, { code: 'invalid-zip' })
        fs.writeFileSync(destination, Buffer.alloc(0))
        extractedFiles += 1
        continue
      }
      if (method === 0 && compressedSize !== size) {
        throw new TransferError(`ZIP 条目大小不一致：${name}`, { code: 'invalid-zip' })
      }
      let runningCrc = 0
      let written = 0
      const meter = new Transform({
        transform(chunk, _encoding, callback) {
          runningCrc = crc32Update(runningCrc, chunk)
          written += chunk.length
          if (written > size) {
            callback(new TransferError(`ZIP 条目解压后超出声明大小：${name}`, { code: 'zip-too-large' }))
            return
          }
          callback(null, chunk)
        },
      })
      const source = fs.createReadStream(zipPath, { start: dataStart, end: dataStart + compressedSize - 1 })
      const output = fs.createWriteStream(destination, { flags: 'wx' })
      if (method === 8) {
        await pipeline(source, zlib.createInflateRaw(), meter, output)
      } else {
        await pipeline(source, meter, output)
      }
      if (written !== size || runningCrc !== crc) {
        throw new TransferError(`ZIP 条目校验失败：${name}`, { code: 'invalid-zip' })
      }
      extractedFiles += 1
    }
    return { files: extractedFiles, bytes: totalBytes }
  } finally {
    for (const handle of handles) {
      try {
        await handle.close()
      } catch {
        // Best-effort cleanup.
      }
    }
    fs.closeSync(fd)
  }
}
