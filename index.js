/**
 * Host half of dsh-offline-transfer.
 *
 * The service builds request bundles on an offline device, imports and
 * downloads those bundles on an online device, and imports the returned
 * payload on the offline device again. The same operations are exposed to the
 * Web page through authenticated routes and to agents through one
 * `offline_transfer` tool.
 */
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { OfflineTransferService } from './lib/service.js'
import { detectNetworkFailure, networkFailureNotice } from './lib/notice.js'
import { TransferError, formatBytes } from './lib/util.js'

export { OfflineTransferService }
export { detectNetworkFailure } from './lib/notice.js'

export const name = 'dsh-offline-transfer'
export const inject = ['connection']

const ACTION_LIMIT_BYTES = 128 * 1024
const API_PREFIX = '/api/offline-transfer'
const NOTICE_COOLDOWN_MS = 45_000

const TOOL_GUIDANCE = [
  'Use `offline_transfer` to move resources to an offline DSH device when direct downloads are unavailable.',
  'When a download or install attempt fails with a network error, or the user asks to fetch resources for an offline device, do not keep retrying the network: call `offline_transfer` with action "request" and record the exact Python requirements or direct HTTP(S) URLs in `items`. Give each item a short `reason` and set the request `title` and `note` so the user knows why it is needed.',
  'For Python packages use items like `{"kind":"python","requirements":["numpy==2.1.0"]}`. On offline Windows pass the target Python/platform when known, for example `targetPython: "3.12"` and `targetPlatform: "win_amd64"`; otherwise the plugin tries to detect the local Python. For executables, libraries and other files use direct URLs like `{"kind":"url","url":"https://...","filename":"tool.exe","sha256":"..."}`. Only include a `sha256` when you actually know it; never invent one.',
  'The action returns the path of a request ZIP in the local outbox. Tell the user to copy that archive to an online computer.',
  'On an online DSH: use action "import" with the request ZIP path (or put bundles into the inbox and omit `path`), then action "process" with the returned `requestId`. The result ZIP is written to the outbox; tell the user to copy it back.',
  'On the offline device: use action "import" with the returned result ZIP/folder path, then action "status" to get the local absolute paths and offline pip install commands. Continue the original task using those local files. Never call action "process" unless this computer actually has internet access.',
].join('\n')

function json(status, value) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

function success(value) {
  return json(200, { ok: true, ...value })
}

function failure(error, status = 200) {
  return json(status, {
    ok: false,
    error: String(error?.message ?? error).slice(0, 2500),
    code: typeof error?.code === 'string' ? error.code : undefined,
  })
}

async function readJsonBody(request) {
  const contentType = String(request.headers.get('content-type') ?? '').split(';', 1)[0].trim().toLowerCase()
  if (contentType !== 'application/json') {
    return { response: failure(new TransferError('content-type must be application/json', { code: 'bad-request' }), 415) }
  }
  let text
  try {
    text = await request.text()
  } catch {
    return { response: failure(new TransferError('请求正文无法读取', { code: 'bad-request' }), 400) }
  }
  if (Buffer.byteLength(text) > ACTION_LIMIT_BYTES) {
    return { response: failure(new TransferError('请求正文过大', { code: 'bad-request' }), 413) }
  }
  let body
  try {
    body = JSON.parse(text)
  } catch {
    return { response: failure(new TransferError('请求正文必须是 JSON', { code: 'bad-request' }), 400) }
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { response: failure(new TransferError('请求正文必须是 JSON 对象', { code: 'bad-request' }), 400) }
  }
  return { body }
}

function makeRoutes(service) {
  return [
    {
      path: `${API_PREFIX}/state`,
      methods: ['GET'],
      requestBody: 'buffered',
      async fetch() {
        try {
          return success(service.getState())
        } catch (error) {
          return failure(error)
        }
      },
    },
    {
      path: `${API_PREFIX}/action`,
      methods: ['POST'],
      requestBody: 'buffered',
      async fetch(request) {
        const { response, body } = await readJsonBody(request)
        if (response !== undefined) return response
        try {
          const action = typeof body.action === 'string' ? body.action : ''
          if (action === 'import') {
            if (typeof body.path === 'string' && body.path.trim() !== '') {
              const imported = await service.locateBundle(body.path)
              return success({ imports: [imported], errors: [] })
            }
            return success(await service.importInbox())
          }
          if (action === 'process') {
            const started = service.startProcess(body.requestId, { force: body.force === true })
            return success({ job: started.job })
          }
          return failure(new TransferError(`未知操作：${JSON.stringify(action)}`, { code: 'unknown-action' }), 400)
        } catch (error) {
          return failure(error)
        }
      },
    },
    {
      path: `${API_PREFIX}/download`,
      methods: ['GET'],
      requestBody: 'buffered',
      async fetch(request) {
        try {
          const url = new URL(request.url)
          const info = service.downloadInfo(url.searchParams.get('type') ?? '', url.searchParams.get('id') ?? '')
          const stat = fs.statSync(info.path)
          const stream = Readable.toWeb(fs.createReadStream(info.path))
          return new Response(stream, {
            status: 200,
            headers: {
              'content-type': info.contentType,
              'content-length': String(stat.size),
              'content-disposition': `attachment; filename="${info.fileName}"`,
              'cache-control': 'no-store',
              'x-content-type-options': 'nosniff',
            },
          })
        } catch (error) {
          return failure(error, error?.code === 'not-found' ? 404 : 400)
        }
      },
    },
  ]
}

function resultText(result) {
  const parts = []
  if (Array.isArray(result?.content)) {
    for (const block of result.content) {
      if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    }
  }
  if (typeof result?.error?.message === 'string') parts.push(result.error.message)
  if (parts.length === 0 && result?.value !== undefined) {
    try {
      parts.push(JSON.stringify(result.value))
    } catch {
      // Ignore unserializable values.
    }
  }
  const text = parts.join('\n')
  if (text.length <= 30_000) return text
  return `${text.slice(0, 6000)}\n…\n${text.slice(-20_000)}`
}

function createNoticeMessage(failureName) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: networkFailureNotice(failureName) }],
    source: {
      kind: 'offline-transfer',
      form: 'notice',
      summary: 'Network failure detected; offline resource request suggested',
    },
  }
}

/**
 * Watch tool outcomes for connectivity failures and attach one bounded notice
 * to the next model step. The model still decides whether a resource is
 * actually needed; the plugin never submits a request on its own.
 */
function installFailureNotice(ctx) {
  const lastNotice = new WeakMap()
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    try {
      if (exec?.name === 'offline_transfer' || exec?.agent === undefined || exec?.signal?.aborted) return decision
      if (!result || (result.isError !== true && result.isError !== false)) return decision
      const text = resultText(result)
      if (text === '') return decision
      const failureName = detectNetworkFailure(text)
      if (failureName === null) return decision
      const now = Date.now()
      if (now - (lastNotice.get(exec.agent) ?? 0) < NOTICE_COOLDOWN_MS) return decision
      lastNotice.set(exec.agent, now)
      const contexts = Array.isArray(decision.additionalContexts) ? decision.additionalContexts : []
      return {
        ...decision,
        additionalContexts: [...contexts, createNoticeMessage(failureName.name)],
      }
    } catch {
      return decision
    }
  })
}

function renderRequestValue(value) {
  const lines = []
  lines.push('Offline resource request created.')
  lines.push(`Request id: ${value.id}`)
  lines.push(`Title: ${value.title}`)
  lines.push(`Items: ${value.itemCount}`)
  for (const item of value.items ?? []) lines.push(`- ${item.id} [${item.kind}] ${item.name}`)
  lines.push(`Request ZIP: ${value.zipPath}`)
  lines.push(`Request folder: ${value.requestDir}`)
  lines.push('Ask the user to copy the request ZIP to an online computer.')
  lines.push('Online DSH next steps: offline_transfer(action:"import", path:"<request zip path>") then offline_transfer(action:"process", requestId:"' + value.id + '").')
  lines.push(`After the result ZIP returns here, call offline_transfer(action:"import", path:"<result zip or downloaded folder>") and then action "status".`)
  return [{ type: 'text', text: lines.join('\n') }]
}

function renderImportValue(value) {
  const lines = ['Import finished.']
  for (const imported of value.imports ?? []) {
    if (imported.type === 'request') {
      lines.push(`- Request ${imported.requestId} "${imported.title}": ${imported.itemCount} item(s)${imported.alreadyImported ? ' (already imported)' : ''}.`)
      if (!imported.alreadyImported) lines.push(`  Run offline_transfer(action:"process", requestId:"${imported.requestId}") on this online device.`)
    } else if (imported.type === 'result') {
      lines.push(`- Result ${imported.resultId} for request ${imported.requestId} "${imported.title}": ${imported.status} (${imported.summary?.downloaded ?? '?'}/${imported.summary?.total ?? '?'} downloaded)${imported.alreadyImported ? ' (already imported)' : ''}.`)
      lines.push(`  Local folder: ${imported.localPath}`)
    } else {
      lines.push(`- Imported: ${JSON.stringify(imported)}`)
    }
  }
  for (const issue of value.errors ?? []) lines.push(`- ERROR ${issue.name ?? ''}: ${issue.error}`)
  if ((value.imports ?? []).some((item) => item.type === 'result')) {
    lines.push('Run offline_transfer(action:"status") to list the local file paths and Python offline install commands.')
  }
  if ((value.imports ?? []).length === 0 && (value.errors ?? []).length === 0) {
    lines.push('Nothing was imported. Put a request/result ZIP or folder into the inbox or pass an explicit path.')
  }
  return [{ type: 'text', text: lines.join('\n') }]
}

function renderProcessValue(value) {
  const job = value.job ?? {}
  const lines = []
  lines.push(`Processing ${job.status ?? 'unknown'} for request ${job.requestId ?? '?'}.${job.reused ? ' A complete result already existed.' : ''}`)
  const result = job.result
  if (result) {
    lines.push(`Result status: ${result.status} (${result.summary?.downloaded ?? '?'}/${result.summary?.total ?? '?'} downloaded)`)
    lines.push(`Result ZIP: ${result.zipPath}`)
    lines.push(`Result id: ${result.resultId}`)
    if (result.status !== 'complete') {
      lines.push('Some items failed. See the result manifest or run the failed items separately; the result ZIP still contains diagnostics.')
    }
    lines.push('Tell the user to copy the result ZIP back to the offline computer.')
  }
  if (job.error) lines.push(`Error: ${job.error}`)
  if (Array.isArray(job.logs) && job.logs.length > 0) {
    lines.push('Recent log:')
    for (const line of job.logs.slice(-12)) lines.push(`- ${line}`)
  }
  return [{ type: 'text', text: lines.join('\n') }]
}

function renderStatusValue(value) {
  const lines = []
  lines.push(`Offline transfer storage: ${value.paths?.storageDir ?? '?'}`)
  lines.push(`Inbox: ${value.paths?.inboxDir ?? '?'}`)
  lines.push(`Outbox: ${value.paths?.outboxDir ?? '?'}`)
  lines.push(`Runtime: DSH ${value.runtime?.dshVersion ?? '?'} / ${value.runtime?.os ?? '?'} / ${value.runtime?.arch ?? '?'}`)
  const localRequests = value.localRequests ?? []
  lines.push('')
  lines.push(`Local request bundles (${localRequests.length}):`)
  if (localRequests.length === 0) lines.push('(none)')
  for (const item of localRequests) {
    lines.push(`- ${item.id} "${item.title}" — ${item.itemCount} item(s); ZIP: ${item.zipPath}${item.zipExists ? '' : ' (missing)'}; results received: ${item.receivedCount}`)
  }
  const received = value.received ?? []
  lines.push('')
  lines.push(`Imported resource results (${received.length} of ${value.totalReceived ?? received.length} shown):`)
  if (received.length === 0) lines.push('(none)')
  let fileLines = 0
  for (const record of received) {
    lines.push(`- Request ${record.requestId} / result ${record.resultId} "${record.title}" — ${record.status}`)
    lines.push(`  Local folder: ${record.localPath}`)
    for (const item of record.items ?? []) {
      lines.push(`  - [${item.status}] ${item.id} ${item.name} (${item.kind})`)
      if (item.error) lines.push(`    Error: ${String(item.error).slice(0, 400)}`)
      if (item.installCommand) lines.push(`    Offline install: ${item.installCommand}`)
      for (const file of item.files ?? []) {
        if (fileLines >= 60) {
          lines.push('    … more files omitted; read the manifest.json in the local folder for the complete list.')
          break
        }
        lines.push(`    File: ${file.localPath}${file.exists === false ? ' (MISSING)' : ''}${file.bytes ? ` [${formatBytes(file.bytes)}]` : ''}`)
        fileLines += 1
      }
    }
  }
  const online = value.onlineRequests ?? []
  lines.push('')
  lines.push(`Online-side imported requests (${online.length}):`)
  if (online.length === 0) lines.push('(none)')
  for (const item of online) {
    lines.push(`- ${item.id} "${item.title}" — ${item.status}; ${item.itemCount} item(s)${item.result?.zipPath ? `; result ZIP: ${item.result.zipPath}` : ''}${item.error ? `; error: ${item.error}` : ''}`)
  }
  const jobs = (value.jobs ?? []).filter((job) => job.status === 'running' || job.status === 'failed')
  if (jobs.length > 0) {
    lines.push('')
    lines.push('Active or failed jobs:')
    for (const job of jobs) {
      lines.push(`- ${job.id} request ${job.requestId}: ${job.status}${job.error ? ` — ${job.error}` : ''}`)
    }
  }
  lines.push('')
  lines.push(`Inbox entries (${(value.inbox ?? []).length}):`)
  if ((value.inbox ?? []).length === 0) lines.push('(none)')
  for (const item of value.inbox ?? []) lines.push(`- ${item.name} (${item.entryType}) ${item.path}`)
  return [{ type: 'text', text: lines.join('\n') }]
}

export function makeTools(service) {
  return [{
    name: 'offline_transfer',
    description: 'Create and exchange offline resource bundles. Use action "request" when a download fails or resources are needed on this offline device; use "import" and "process" on an online DSH to download a request and produce a result bundle; use "import" and "status" on the offline device to access imported files and offline pip install commands.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['request', 'import', 'process', 'status'],
          description: 'request: create a bundle for resources to download. import: import bundle(s) from path, or all valid entries in the inbox when path is omitted. process: download a previously imported online request and produce a result ZIP. status: list local bundles, imported resources, local paths and jobs.',
        },
        title: { type: 'string', maxLength: 160, description: 'Short title shown to the user for a new request.' },
        note: { type: 'string', maxLength: 4000, description: 'Why the resources are needed and how they will be used, for the user and the online operator.' },
        items: {
          type: 'array',
          minItems: 1,
          maxItems: 100,
          items: {
            type: 'object',
            properties: {
              kind: { type: 'string', description: '"python" for pip packages, or "url" for a direct HTTP(S) file. Aliases file/exe/library map to url.' },
              name: { type: 'string', description: 'Display name; defaults to the package name or filename.' },
              requirements: { type: 'array', items: { type: 'string' }, description: 'Python only: PEP 508 requirement strings, e.g. ["numpy==2.1.0"]. Transitive wheels are resolved by pip.' },
              spec: { type: 'string', description: 'Python only when requirements is omitted: specifier appended to name, e.g. ">=2.31,<3".' },
              version: { type: 'string', description: 'Python only when requirements is omitted: exact version appended to name with ==.' },
              url: { type: 'string', description: 'Direct http(s) URL for a url item.' },
              filename: { type: 'string', description: 'URL items: filename to save as. Defaults to the URL basename.' },
              sha256: { type: 'string', description: 'Optional known SHA-256; do not invent it.' },
              indexUrl: { type: 'string', description: 'Python only: optional alternate PyPI index URL.' },
              reason: { type: 'string', maxLength: 500, description: 'Why this specific item is needed.' },
              target: {
                type: 'object',
                description: 'Python only: optional per-item target overriding targetPython/targetPlatform/targetImplementation/targetAbi.',
                properties: {
                  python: { type: 'string' },
                  platform: { type: 'string' },
                  implementation: { type: 'string' },
                  abi: { type: 'string' },
                },
              },
            },
            additionalProperties: false,
          },
          description: 'Resources to obtain. Python items resolve wheels with pip for the target environment; url items are downloaded directly.',
        },
        targetPython: { type: 'string', description: 'Python items: offline target Python, e.g. "3.12". Tried from the local interpreter when omitted.' },
        targetPlatform: { type: 'string', description: 'Python items: pip platform tag, e.g. "win_amd64".' },
        targetImplementation: { type: 'string', description: 'Python items: pip implementation, default "cp".' },
        targetAbi: { type: 'string', description: 'Python items: pip ABI tag, e.g. "cp312". Defaults from targetPython.' },
        indexUrl: { type: 'string', description: 'Python items: optional PyPI index URL for the whole request.' },
        path: { type: 'string', description: 'For action "import": path to a request/result ZIP or folder. When omitted, every valid inbox entry is imported.' },
        requestId: { type: 'string', description: 'For action "process" or "status": the request id returned by action "request" or "import".' },
        force: { type: 'boolean', description: 'For action "process": download again even if a complete result already exists.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    timeoutMs: 3_600_000,
    output: {
      schema: {
        type: 'object',
        properties: { action: { type: 'string' } },
        required: ['action'],
      },
      render(_args, value) {
        if (value?.action === 'request') return renderRequestValue(value)
        if (value?.action === 'import') return renderImportValue(value)
        if (value?.action === 'process') return renderProcessValue(value)
        if (value?.action === 'status') return renderStatusValue(value)
        return [{ type: 'text', text: JSON.stringify(value) }]
      },
    },
    guidance: {
      section: 'offline-transfer',
      order: 'TOOLS_SDK',
      text: TOOL_GUIDANCE,
    },
    async execute(args, exec) {
      if (args === null || typeof args !== 'object' || Array.isArray(args)) {
        throw new TransferError('offline_transfer expects an object argument.', { code: 'invalid-input' })
      }
      const action = typeof args.action === 'string' ? args.action : ''
      if (action === 'request') {
        const created = await service.createRequest({
          title: args.title,
          note: args.note,
          items: args.items,
          indexUrl: args.indexUrl,
          target: {
            python: args.targetPython,
            platform: args.targetPlatform,
            implementation: args.targetImplementation,
            abi: args.targetAbi,
          },
          sessionId: exec?.agent?.id,
        })
        return { action, ...created }
      }
      if (action === 'import') {
        if (typeof args.path === 'string' && args.path.trim() !== '') {
          const imported = await service.locateBundle(args.path)
          return { action, imports: [imported], errors: [] }
        }
        return { action, ...(await service.importInbox()) }
      }
      if (action === 'process') {
        if (typeof args.requestId !== 'string' || args.requestId.trim() === '') {
          throw new TransferError('action "process" needs requestId.', { code: 'invalid-input' })
        }
        const started = service.startProcess(args.requestId, { force: args.force === true })
        const job = await started.done
        return { action, job }
      }
      if (action === 'status') {
        const status = await service.agentStatus({ requestId: args.requestId })
        return { action, ...status }
      }
      throw new TransferError(`Unknown action: ${JSON.stringify(action)}`, { code: 'unknown-action' })
    },
  }]
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{storageDir?: string, downloadTimeoutMs?: number, pipTimeoutMs?: number, maxFileBytes?: number, maxImportBytes?: number, python?: string, pipIndexUrl?: string}} [config]
 */
export function apply(ctx, config = {}) {
  const service = new OfflineTransferService({
    ctx,
    config,
    logger: ctx.logger ?? console,
  })
  ctx.effect(() => () => service.dispose(), 'dsh-offline-transfer: cleanup')
  ctx.inject(['connection'], (scoped) => {
    scoped.effect(() => {
      const disposers = makeRoutes(service).map((route) => scoped.connection.fetch.register(route))
      return () => {
        for (const dispose of disposers) {
          try {
            void dispose()
          } catch {
            // Unloading after the HTTP carrier is gone is fine.
          }
        }
      }
    })
  })
  ctx.inject(['tools'], (scoped) => {
    scoped.effect(() => {
      const disposers = makeTools(service).map((tool) => scoped.tools.register(tool))
      return () => {
        for (const dispose of disposers) {
          try {
            void dispose()
          } catch {
            // Unloading after the tool registry is gone is fine.
          }
        }
      }
    })
  })
  installFailureNotice(ctx)
}

export default apply
