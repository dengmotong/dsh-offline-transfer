import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { spawn, spawnSync } from 'node:child_process'
import { OfflineTransferService } from '../lib/service.js'
import { extractZip, zipDirectory } from '../lib/zip.js'
import { detectNetworkFailure } from '../lib/notice.js'
import { renderFilesTxt, renderRequestReadme } from '../lib/scripts.js'

const BASE = process.cwd()

function tempDir(prefix = 'dotf-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function removeDir(directory) {
  fs.rmSync(directory, { recursive: true, force: true })
}

async function startServer(handler) {
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

function makeService(storageDir) {
  return new OfflineTransferService({ config: { storageDir }, logger: { warn() {}, debug() {}, info() {} } })
}

async function extractFolder(zipPath, folder) {
  fs.mkdirSync(folder, { recursive: true })
  await extractZip(zipPath, folder)
  const entries = fs.readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isDirectory())
  assert.equal(entries.length, 1)
  return path.join(folder, entries[0].name)
}

async function waitForProcess(command, args, options = {}) {
  return await new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], ...options })
    let output = ''
    child.stdout.on('data', (chunk) => { output += chunk })
    child.stderr.on('data', (chunk) => { output += chunk })
    child.once('error', reject)
    child.once('close', (code) => resolve({ code, output }))
  })
}

test('URL request → online download → offline import round trip', async () => {
  const root = tempDir()
  const payload = Buffer.from('offline payload from a local server\n')
  const server = await startServer((_request, response) => {
    response.writeHead(200, { 'content-length': payload.length, 'content-type': 'application/octet-stream' })
    response.end(payload)
  })
  try {
    const offline = makeService(path.join(root, 'offline'))
    const online = makeService(path.join(root, 'online'))
    const created = await offline.createRequest({
      title: 'round trip',
      note: 'needed for the test',
      items: [{ kind: 'url', url: `${server.url}/assets/tool.bin`, reason: 'test resource' }],
      sessionId: 'session-test',
    })
    assert.match(created.id, /^req-/)
    assert.equal(fs.existsSync(created.zipPath), true)
    assert.equal(created.items[0].name, 'tool.bin')
    for (const file of ['manifest.json', 'README.md', 'files.txt', 'download.ps1', 'run-download.cmd', 'download.sh', 'download.py']) {
      assert.equal(fs.existsSync(path.join(created.requestDir, file)), true, `${file} is generated`)
    }
    const manifest = JSON.parse(fs.readFileSync(path.join(created.requestDir, 'manifest.json'), 'utf8'))
    assert.equal(manifest.schema, 'dsh-offline-transfer/request/v1')
    assert.equal(manifest.items[0].filename, 'tool.bin')
    assert.equal(renderRequestReadme(manifest, { requestZipName: created.zipFileName }).includes('run-download.cmd'), true)
    assert.equal(renderFilesTxt(manifest).includes(`${server.url}/assets/tool.bin`), true)

    const requestImport = await online.locateBundle(created.zipPath)
    assert.equal(requestImport.type, 'request')
    assert.equal(requestImport.alreadyImported, false)
    const again = await online.locateBundle(created.zipPath)
    assert.equal(again.alreadyImported, true)

    const started = online.startProcess(requestImport.requestId)
    const job = await started.done
    assert.equal(job.status, 'succeeded')
    assert.equal(job.result.status, 'complete')
    assert.deepEqual(job.result.summary, { total: 1, downloaded: 1, failed: 0 })
    const reused = await online.startProcess(requestImport.requestId).done
    assert.equal(reused.reused, true)
    assert.equal(reused.result.status, 'complete')

    const download = online.downloadInfo('result', requestImport.requestId)
    const resultImport = await offline.locateBundle(download.path)
    assert.equal(resultImport.type, 'result')
    assert.equal(resultImport.status, 'complete')
    const duplicate = await offline.locateBundle(download.path)
    assert.equal(duplicate.alreadyImported, true)

    const status = await offline.agentStatus({ requestId: requestImport.requestId })
    assert.equal(status.received.length, 1)
    const file = status.received[0].items[0].files[0]
    assert.equal(fs.readFileSync(file.localPath, 'utf8'), payload.toString('utf8'))
    assert.equal(file.exists, true)
    const state = offline.getState()
    assert.equal(state.localRequests[0].receivedCount, 1)
  } finally {
    await server.close()
    removeDir(root)
  }
})

test('checksum mismatch fails the item but still exports a result bundle', async () => {
  const root = tempDir()
  const server = await startServer((_request, response) => {
    response.writeHead(200)
    response.end('not the expected content')
  })
  try {
    const offline = makeService(path.join(root, 'offline'))
    const online = makeService(path.join(root, 'online'))
    const wrong = '0'.repeat(64)
    const created = await offline.createRequest({
      title: 'bad checksum',
      items: [{ kind: 'url', url: `${server.url}/bad.bin`, sha256: wrong }],
    })
    const imported = await online.locateBundle(created.zipPath)
    const job = await online.startProcess(imported.requestId).done
    assert.equal(job.status, 'succeeded')
    assert.equal(job.result.status, 'failed')
    assert.equal(job.result.summary.failed, 1)
    const resultZip = online.downloadInfo('result', imported.requestId).path
    const received = await offline.locateBundle(resultZip)
    assert.equal(received.status, 'failed')
    const status = await offline.agentStatus({ requestId: imported.requestId })
    assert.match(status.received[0].items[0].error, /SHA-256/)
    assert.equal(status.received[0].items[0].files.length, 0)
  } finally {
    await server.close()
    removeDir(root)
  }
})

test('Python requests record complete target tags and reject pip options', async () => {
  const root = tempDir()
  try {
    const offline = makeService(path.join(root, 'offline'))
    const created = await offline.createRequest({
      title: 'python target',
      items: [{ kind: 'python', requirements: ['six==1.16.0'], reason: 'test' }],
      target: { python: '3.12', platform: 'win_amd64' },
    })
    const manifest = JSON.parse(fs.readFileSync(path.join(created.requestDir, 'manifest.json'), 'utf8'))
    assert.deepEqual(manifest.target, {
      python: '3.12',
      platform: 'win_amd64',
      implementation: 'cp',
      abi: 'cp312',
    })
    assert.deepEqual(manifest.items[0].requirements, ['six==1.16.0'])
    assert.deepEqual(manifest.items[0].target, manifest.target)
    assert.equal(manifest.generator.name, 'dsh-offline-transfer')
    await assert.rejects(() => offline.createRequest({
      items: [{ kind: 'python', requirements: ['--index-url https://evil.example'] }],
      target: { python: '3.12', platform: 'win_amd64' },
    }), /不能以 - 开头/)
    await assert.rejects(() => offline.createRequest({
      items: [{ kind: 'url', url: 'file:///C:/Windows/win.ini' }],
    }), /只支持 http\/https/)
  } finally {
    removeDir(root)
  }
})

test('tampered result bundles are rejected and leave no imported files', async () => {
  const root = tempDir()
  const payload = Buffer.from('original bytes')
  const server = await startServer((_request, response) => {
    response.writeHead(200, { 'content-length': payload.length })
    response.end(payload)
  })
  try {
    const offline = makeService(path.join(root, 'offline'))
    const online = makeService(path.join(root, 'online'))
    const created = await offline.createRequest({ items: [{ kind: 'url', url: `${server.url}/data.bin` }] })
    const imported = await online.locateBundle(created.zipPath)
    const job = await online.startProcess(imported.requestId).done
    assert.equal(job.result.status, 'complete')
    const resultZip = online.downloadInfo('result', imported.requestId).path

    const extracted = await extractFolder(resultZip, path.join(root, 'extract'))
    fs.writeFileSync(path.join(extracted, 'payload', 'item-1', 'data.bin'), Buffer.from('tampered bytes'))
    const tamperedZip = path.join(root, 'tampered.zip')
    zipDirectory(extracted, tamperedZip, { prefix: 'offline-result-tampered' })
    await assert.rejects(() => offline.locateBundle(tamperedZip), /SHA-256|大小不符/)
    assert.equal(fs.existsSync(path.join(root, 'offline', 'downloads', imported.requestId)), false)
  } finally {
    await server.close()
    removeDir(root)
  }
})

test('request id collisions with different contents are rejected', async () => {
  const root = tempDir()
  try {
    const offline = makeService(path.join(root, 'offline'))
    const online = makeService(path.join(root, 'online'))
    const created = await offline.createRequest({ title: 'original title', items: [{ kind: 'url', url: 'https://example.com/a.bin' }] })
    await online.locateBundle(created.zipPath)
    const extracted = await extractFolder(created.zipPath, path.join(root, 'extract'))
    const manifestFile = path.join(extracted, 'manifest.json')
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
    manifest.title = 'changed title'
    fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2))
    const changedZip = path.join(root, 'changed.zip')
    zipDirectory(extracted, changedZip, { prefix: 'offline-request-changed' })
    await assert.rejects(() => online.locateBundle(changedZip), /内容不同/)
  } finally {
    removeDir(root)
  }
})

test('ZIP extraction and bundle import reject path traversal', async () => {
  const root = tempDir()
  try {
    const source = path.join(root, 'source')
    fs.mkdirSync(source)
    fs.writeFileSync(path.join(source, 'evil.txt'), 'evil')
    const zipPath = path.join(root, 'evil.zip')
    zipDirectory(source, zipPath, { prefix: '../escape' })
    const service = makeService(path.join(root, 'data'))
    await assert.rejects(() => service.locateBundle(zipPath), /不安全|逃出|ZIP/)
    assert.equal(fs.existsSync(path.join(path.dirname(path.dirname(root)), 'escape')), false)
  } finally {
    removeDir(root)
  }
})

test('inbox import processes both request and result bundles', async () => {
  const root = tempDir()
  const payload = Buffer.from('inbox flow')
  const server = await startServer((_request, response) => {
    response.writeHead(200, { 'content-length': payload.length })
    response.end(payload)
  })
  try {
    const offline = makeService(path.join(root, 'offline'))
    const online = makeService(path.join(root, 'online'))
    const created = await offline.createRequest({ items: [{ kind: 'url', url: `${server.url}/inbox.bin` }] })
    fs.copyFileSync(created.zipPath, path.join(online.paths.inboxDir, path.basename(created.zipPath)))
    const first = await online.importInbox()
    assert.equal(first.errors.length, 0)
    assert.equal(first.imports.length, 1)
    assert.equal(first.imports[0].type, 'request')
    const job = await online.startProcess(first.imports[0].requestId).done
    assert.equal(job.result.status, 'complete')
    fs.copyFileSync(online.downloadInfo('result', first.imports[0].requestId).path, path.join(offline.paths.inboxDir, path.basename(online.downloadInfo('result', first.imports[0].requestId).fileName)))
    const second = await offline.importInbox()
    assert.equal(second.errors.length, 0)
    assert.equal(second.imports[0].type, 'result')
    assert.equal(second.imports[0].status, 'complete')
    assert.equal(offline.inboxEntries().length, 1)
  } finally {
    await server.close()
    removeDir(root)
  }
})

test('nested downloaded folder inside a request directory is preferred', async () => {
  const root = tempDir()
  const payload = Buffer.from('nested result')
  const server = await startServer((_request, response) => {
    response.writeHead(200, { 'content-length': payload.length })
    response.end(payload)
  })
  try {
    const offline = makeService(path.join(root, 'offline'))
    const online = makeService(path.join(root, 'online'))
    const created = await offline.createRequest({ items: [{ kind: 'url', url: `${server.url}/nested.bin` }] })
    const requestFolder = await extractFolder(created.zipPath, path.join(root, 'request-extract'))
    const imported = await online.locateBundle(created.zipPath)
    const job = await online.startProcess(imported.requestId).done
    assert.equal(job.result.status, 'complete')
    const resultFolder = await extractFolder(online.downloadInfo('result', imported.requestId).path, path.join(root, 'result-extract'))
    const downloaded = path.join(requestFolder, 'downloaded')
    fs.renameSync(resultFolder, downloaded)
    const received = await offline.locateBundle(requestFolder)
    assert.equal(received.type, 'result')
    assert.equal(received.status, 'complete')
  } finally {
    await server.close()
    removeDir(root)
  }
})

test('standalone download.py script produces an importable result folder', async (t) => {
  const python = spawnSync('python3', ['--version'], { encoding: 'utf8' })
  if (python.status !== 0) {
    t.skip('python3 is not available')
    return
  }
  const root = tempDir()
  const payload = Buffer.from('standalone script payload')
  const server = await startServer((_request, response) => {
    response.writeHead(200, { 'content-length': payload.length })
    response.end(payload)
  })
  try {
    const offline = makeService(path.join(root, 'offline'))
    const created = await offline.createRequest({ items: [{ kind: 'url', url: `${server.url}/script.bin` }] })
    const requestFolder = await extractFolder(created.zipPath, path.join(root, 'request'))
    const run = await waitForProcess('python3', [path.join(requestFolder, 'download.py')])
    assert.equal(run.code, 0, run.output)
    assert.equal(fs.existsSync(path.join(requestFolder, 'downloaded', 'manifest.json')), true)
    const received = await offline.locateBundle(requestFolder)
    assert.equal(received.type, 'result')
    assert.equal(received.status, 'complete')
    const status = await offline.agentStatus({ requestId: created.id })
    assert.equal(fs.readFileSync(status.received[0].items[0].files[0].localPath, 'utf8'), payload.toString('utf8'))
  } finally {
    await server.close()
    removeDir(root)
  }
})

test('network failure detection is specific to connectivity errors', () => {
  assert.equal(detectNetworkFailure('curl: (6) Could not resolve host: pypi.org')?.name, 'dns')
  assert.equal(detectNetworkFailure('pip._vendor.urllib3.exceptions.NewConnectionError: Failed to establish a new connection')?.name, 'connection-failed')
  assert.equal(detectNetworkFailure("Error: connect ECONNREFUSED 127.0.0.1:443")?.name, 'refused')
  assert.equal(detectNetworkFailure('The operation has timed out.')?.name, 'timeout')
  assert.equal(detectNetworkFailure('SyntaxError: Unexpected token <'), null)
  assert.equal(detectNetworkFailure('ERROR: No matching distribution found for definitely-not-a-package'), null)
})
