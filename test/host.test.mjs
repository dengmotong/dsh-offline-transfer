import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply, makeTools } from '../index.js'

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dotf-host-'))
}

test('agent tool dispatches actions and returns the session id', async () => {
  const calls = []
  const fakeJob = {
    id: 'job-1',
    kind: 'process',
    requestId: 'req-abc',
    status: 'succeeded',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:01.000Z',
    progress: { done: 1, total: 1, current: '' },
    error: null,
    result: {
      requestId: 'req-abc',
      resultId: 'res-1',
      status: 'complete',
      summary: { total: 1, downloaded: 1, failed: 0 },
      zipFileName: 'offline-result-req-abc.zip',
      zipPath: '/data/outbox/offline-result-req-abc.zip',
    },
    logs: ['done'],
    reused: false,
  }
  const service = {
    async createRequest(input) {
      calls.push(['create', input])
      return {
        id: 'req-abc',
        title: input.title,
        itemCount: 1,
        items: [{ id: 'item-1', kind: 'url', name: 'tool.exe' }],
        zipPath: '/data/outbox/offline-request-req-abc.zip',
        requestDir: '/data/requests/req-abc',
      }
    },
    async locateBundle(sourcePath) {
      calls.push(['locate', sourcePath])
      return { type: 'request', requestId: 'req-abc', title: 't', itemCount: 1, alreadyImported: false }
    },
    async importInbox() {
      calls.push(['inbox'])
      return { imports: [], errors: [] }
    },
    startProcess(requestId, options) {
      calls.push(['process', requestId, options])
      return { job: fakeJob, done: Promise.resolve(fakeJob) }
    },
    async agentStatus(options) {
      calls.push(['status', options])
      return {
        paths: { storageDir: '/data', inboxDir: '/data/inbox', outboxDir: '/data/outbox' },
        runtime: { dshVersion: '0.3.0-rc.2', os: 'win32', arch: 'x64', version: '0.1.0' },
        localRequests: [],
        received: [],
        totalReceived: 0,
        onlineRequests: [],
        inbox: [],
        jobs: [fakeJob],
      }
    },
  }
  const tool = makeTools(service)[0]
  assert.equal(tool.name, 'offline_transfer')
  assert.ok(tool.parameters.properties.action.enum.includes('request'))
  assert.ok(tool.guidance.text.includes('offline_transfer'))
  const signal = new AbortController().signal
  const agent = { id: 'session-xyz' }

  const created = await tool.execute({
    action: 'request',
    title: 'Need tools',
    items: [{ kind: 'url', url: 'https://example.com/tool.exe' }],
  }, { agent, signal })
  assert.equal(created.action, 'request')
  assert.equal(calls[0][1].sessionId, 'session-xyz')
  assert.match(tool.output.render({}, created)[0].text, /offline_transfer/)

  const imported = await tool.execute({ action: 'import', path: 'C:\\inbox\\request.zip' }, { agent, signal })
  assert.equal(imported.imports.length, 1)
  assert.equal(calls.at(-1)[0], 'locate')

  const processed = await tool.execute({ action: 'process', requestId: 'req-abc' }, { agent, signal })
  assert.equal(processed.job.status, 'succeeded')
  assert.equal(calls.at(-1)[0], 'process')
  assert.match(tool.output.render({}, processed)[0].text, /offline-result-req-abc\.zip/)

  const status = await tool.execute({ action: 'status', requestId: 'req-abc' }, { agent, signal })
  assert.equal(status.action, 'status')
  assert.match(tool.output.render({}, status)[0].text, /Offline transfer storage/)
  assert.equal(calls.at(-1)[1].requestId, 'req-abc')

  await assert.rejects(() => tool.execute({ action: 'nope' }, { agent, signal }), /Unknown action/)
})

test('plugin apply registers routes, tool and a bounded network-failure notice', async () => {
  const root = tempDir()
  const routes = []
  const tools = []
  const listeners = []
  const scoped = {
    effect(effect) { effect(); return () => {} },
    connection: {
      fetch: {
        register(route) {
          routes.push(route)
          return () => {}
        },
      },
    },
    tools: {
      register(tool) {
        tools.push(tool)
        return () => {}
      },
    },
  }
  const ctx = {
    logger: { warn() {}, debug() {}, info() {} },
    effect(effect) { effect(); return () => {} },
    get() { return undefined },
    inject(_names, callback) { callback(scoped) },
    on(name, handler) { listeners.push({ name, handler }) },
  }
  try {
    apply(ctx, { storageDir: path.join(root, 'data') })
    assert.equal(routes.length, 3)
    assert.deepEqual(routes.map((route) => route.path).sort(), [
      '/api/offline-transfer/action',
      '/api/offline-transfer/download',
      '/api/offline-transfer/state',
    ])
    assert.equal(tools.length, 1)
    assert.equal(tools[0].name, 'offline_transfer')
    const post = listeners.find((listener) => listener.name === 'tools/post-execute')
    assert.ok(post)

    const agent = { id: 'session-a' }
    const signal = new AbortController().signal
    const next = async () => ({ kind: 'accept', additionalContexts: [] })
    const first = await post.handler(
      { name: 'bash', agent, signal },
      { isError: true, content: [{ type: 'text', text: 'curl: (6) Could not resolve host: files.pythonhosted.org' }] },
      next,
    )
    assert.equal(first.additionalContexts.length, 1)
    assert.match(first.additionalContexts[0].content[0].text, /offline_transfer/)
    assert.equal(first.additionalContexts[0].role, 'user')
    assert.equal(first.additionalContexts[0].source.kind, 'offline-transfer')

    const second = await post.handler(
      { name: 'bash', agent, signal },
      { isError: true, content: [{ type: 'text', text: 'curl: (6) Could not resolve host: files.pythonhosted.org' }] },
      next,
    )
    assert.equal(second.additionalContexts.length, 0)

    const unrelated = await post.handler(
      { name: 'bash', agent, signal },
      { isError: true, content: [{ type: 'text', text: 'Command exited with code 1: not found' }] },
      next,
    )
    assert.equal(unrelated.additionalContexts.length, 0)

    const ownTool = await post.handler(
      { name: 'offline_transfer', agent, signal },
      { isError: false, content: [{ type: 'text', text: 'status failed: ECONNREFUSED' }] },
      next,
    )
    assert.equal(ownTool.additionalContexts.length, 0)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
