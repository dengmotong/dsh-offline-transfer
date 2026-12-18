import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { extractZip, zipDirectory } from '../lib/zip.js'

function tempDir(prefix = 'dotf-zip-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

test('ZIP round trip preserves nested, empty, binary and Unicode files', async () => {
  const root = tempDir()
  try {
    const source = path.join(root, 'source')
    fs.mkdirSync(path.join(source, 'nested', 'deep'), { recursive: true })
    fs.writeFileSync(path.join(source, 'hello.txt'), 'hello world\n')
    fs.writeFileSync(path.join(source, 'empty.bin'), Buffer.alloc(0))
    fs.writeFileSync(path.join(source, 'nested', 'deep', '数据.bin'), Buffer.from([0, 1, 2, 3, 254, 255]))
    const zipPath = path.join(root, 'bundle.zip')
    const info = zipDirectory(source, zipPath, { prefix: 'bundle', streamStoreThreshold: 16 })
    assert.equal(info.files, 3)
    const destination = path.join(root, 'out')
    await extractZip(zipPath, destination)
    assert.equal(fs.readFileSync(path.join(destination, 'bundle', 'hello.txt'), 'utf8'), 'hello world\n')
    assert.equal(fs.readFileSync(path.join(destination, 'bundle', 'empty.bin')).length, 0)
    assert.deepEqual(
      [...fs.readFileSync(path.join(destination, 'bundle', 'nested', 'deep', '数据.bin'))],
      [0, 1, 2, 3, 254, 255],
    )
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('ZIP extraction detects corrupted payload bytes', async () => {
  const root = tempDir()
  try {
    const source = path.join(root, 'source')
    fs.mkdirSync(source)
    fs.writeFileSync(path.join(source, 'file.txt'), 'abcdef'.repeat(2000))
    const zipPath = path.join(root, 'bundle.zip')
    zipDirectory(source, zipPath, { prefix: 'bundle', streamStoreThreshold: 0 })
    const bytes = fs.readFileSync(zipPath)
    const needle = Buffer.from('abcdef')
    const index = bytes.indexOf(needle)
    assert.notEqual(index, -1)
    bytes[index] = 0x00
    fs.writeFileSync(zipPath, bytes)
    await assert.rejects(() => extractZip(zipPath, path.join(root, 'out')), /校验失败|解压|invalid|ZIP/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('ZIP extraction rejects unsafe paths and symlink entries', async () => {
  const root = tempDir()
  try {
    const source = path.join(root, 'source')
    fs.mkdirSync(source)
    fs.writeFileSync(path.join(source, 'file.txt'), 'x')
    const traversal = path.join(root, 'traversal.zip')
    zipDirectory(source, traversal, { prefix: '../outside' })
    await assert.rejects(() => extractZip(traversal, path.join(root, 'out')), /不安全|逃出/)

    const linkZip = path.join(root, 'link.zip')
    zipDirectory(source, linkZip, { prefix: 'ok' })
    const buffer = fs.readFileSync(linkZip)
    const central = buffer.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
    assert.notEqual(central, -1)
    buffer.writeUInt32LE(0xa1ff0000, central + 38)
    fs.writeFileSync(linkZip, buffer)
    await assert.rejects(() => extractZip(linkZip, path.join(root, 'out2')), /符号链接/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
