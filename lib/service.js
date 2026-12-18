import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import {
  PLUGIN_NAME,
  REQUEST_SCHEMA,
  RESULT_SCHEMA,
  TOOL_VERSION,
  digestRequest,
  requestZipFileName,
  resultZipFileName,
  validateRequestManifest,
  validateResultManifest,
} from './bundles.js'
import {
  TransferError,
  cleanText,
  createId,
  defaultAbi,
  defaultPipPlatform,
  detectPip,
  detectPythonVersion,
  ensureDir,
  filenameFromUrl,
  formatBytes,
  normalizeHttpsUrl,
  normalizeId,
  normalizeRequirement,
  normalizeSha256,
  normalizeTargetShape,
  nowIso,
  pythonCandidates,
  requirementName,
  runProcess,
  sanitizeFilename,
  sha256File,
  sleep,
  tailLines,
  toPosix,
  writeFileAtomic,
  writeJsonFile,
  writeTextFile,
} from './util.js'
import {
  getScriptAssets,
  renderFilesTxt,
  renderRequestReadme,
  renderResultFilesTxt,
  renderResultReadme,
} from './scripts.js'
import { extractZip, zipDirectory } from './zip.js'

const PYTHON_KINDS = new Set(['python', 'python-package', 'pip', 'pypi', 'python_package'])
const URL_KINDS = new Set(['url', 'file', 'exe', 'executable', 'download', 'resource', 'library', 'lib', 'binary'])
const MAX_REQUEST_ITEMS = 100
const MAX_REQUIREMENTS = 50
const MAX_JOBS = 40
const MAX_JOB_LOGS = 40

function positiveInteger(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : fallback
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function normalizeKind(rawKind, raw) {
  let kind = typeof rawKind === 'string' ? rawKind.trim().toLowerCase() : ''
  if (kind === '') {
    if (raw && typeof raw.url === 'string') kind = 'url'
    else if (raw && (raw.requirements !== undefined || raw.version !== undefined || raw.name !== undefined)) kind = 'python'
  }
  if (PYTHON_KINDS.has(kind)) return 'python'
  if (URL_KINDS.has(kind)) return 'url'
  throw new TransferError(`不支持的资源条目类型：${JSON.stringify(String(rawKind ?? '').slice(0, 60))}（支持 python 或 url/file/exe/library）`, {
    code: 'invalid-item',
  })
}

function cleanQuotedPath(rawPath) {
  let text = typeof rawPath === 'string' ? rawPath.trim() : ''
  if (text.length >= 2 && ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))) {
    text = text.slice(1, -1)
  }
  return text
}

function quoteArg(value) {
  const text = String(value)
  return /[\s"]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

function pushLog(job, line) {
  job.logs.push(line)
  if (job.logs.length > MAX_JOB_LOGS) job.logs.splice(0, job.logs.length - MAX_JOB_LOGS)
}

function jobSnapshot(job) {
  return {
    id: job.id,
    kind: job.kind,
    requestId: job.requestId,
    status: job.status,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    progress: { ...job.progress },
    error: job.error,
    result: job.result,
    logs: [...job.logs],
    reused: job.reused === true,
  }
}

function targetFromFlatInput(input) {
  if (!isPlainObject(input)) return {}
  return {
    python: input.targetPython,
    platform: input.targetPlatform,
    implementation: input.targetImplementation,
    abi: input.targetAbi,
  }
}

export class OfflineTransferService {
  constructor({ ctx, config = {}, logger = console, fetchImpl } = {}) {
    this.ctx = ctx
    this.logger = logger
    this.rawConfig = isPlainObject(config) ? config : {}
    let profileContext
    try {
      profileContext = typeof ctx?.get === 'function' ? ctx.get('profileContext') : undefined
    } catch {
      profileContext = undefined
    }
    this.profileDir = typeof profileContext?.dir === 'string' && profileContext.dir !== ''
      ? profileContext.dir
      : (process.env.DSH_PROFILE_DIR || null)
    this.installDir = typeof profileContext?.installAnchor === 'string' && profileContext.installAnchor !== ''
      ? path.dirname(profileContext.installAnchor)
      : (process.env.DSH_INSTALL_DIR || null)
    // The data directory is user-facing (a folder people copy bundles from),
    // so "~" follows the operating system home rather than DSH_HOME.
    const home = os.homedir()
    this.home = home
    const expand = (value) => {
      const text = String(value ?? '')
      if (text === '~') return home
      if (text.startsWith('~/') || text.startsWith('~\\')) return path.join(home, text.slice(2))
      return text
    }
    const storageSetting = typeof this.rawConfig.storageDir === 'string' && this.rawConfig.storageDir.trim() !== ''
      ? this.rawConfig.storageDir
      : path.join('~', 'dsh-offline-transfer')
    this.storageDir = path.resolve(expand(storageSetting))
    this.options = {
      storageDir: this.storageDir,
      downloadTimeoutMs: positiveInteger(this.rawConfig.downloadTimeoutMs, 30 * 60 * 1000),
      pipTimeoutMs: positiveInteger(this.rawConfig.pipTimeoutMs, 30 * 60 * 1000),
      maxFileBytes: positiveInteger(this.rawConfig.maxFileBytes, 2 * 1024 * 1024 * 1024),
      maxImportBytes: positiveInteger(this.rawConfig.maxImportBytes, 8 * 1024 * 1024 * 1024),
      python: typeof this.rawConfig.python === 'string' ? this.rawConfig.python.trim() : '',
      pipIndexUrl: typeof this.rawConfig.pipIndexUrl === 'string' && this.rawConfig.pipIndexUrl.trim() !== ''
        ? normalizeHttpsUrl(this.rawConfig.pipIndexUrl, 'pipIndexUrl')
        : '',
    }
    this.fetchImpl = fetchImpl ?? globalThis.fetch
    this.paths = {
      requestsDir: path.join(this.storageDir, 'requests'),
      workDir: path.join(this.storageDir, 'work'),
      downloadsDir: path.join(this.storageDir, 'downloads'),
      outboxDir: path.join(this.storageDir, 'outbox'),
      inboxDir: path.join(this.storageDir, 'inbox'),
      tmpDir: path.join(this.storageDir, 'tmp'),
    }
    for (const directory of Object.values(this.paths)) ensureDir(directory)
    this.jobs = new Map()
    this.activeJobs = new Map()
    this.jobCounter = 0
    this.disposed = false
    this.runtime = this.readRuntime()
  }

  dispose() {
    this.disposed = true
  }

  expandPath(value) {
    const text = String(value ?? '')
    if (text === '~') return this.home
    if (text.startsWith('~/') || text.startsWith('~\\')) return path.join(this.home, text.slice(2))
    return text
  }

  readRuntime() {
    let dshVersion = '0.0.0'
    if (this.installDir) {
      try {
        const manifest = JSON.parse(fs.readFileSync(path.join(this.installDir, 'package.json'), 'utf8'))
        if (typeof manifest?.version === 'string') dshVersion = manifest.version
      } catch {
        // Keep the fallback version.
      }
    }
    return {
      dshVersion,
      os: process.platform,
      arch: process.arch,
      node: process.version,
      version: TOOL_VERSION,
    }
  }

  runtimeInfo() {
    return {
      ...this.runtime,
      storageDir: this.storageDir,
      inboxDir: this.paths.inboxDir,
      outboxDir: this.paths.outboxDir,
      requestsDir: this.paths.requestsDir,
      downloadsDir: this.paths.downloadsDir,
      workDir: this.paths.workDir,
      config: {
        downloadTimeoutMs: this.options.downloadTimeoutMs,
        pipTimeoutMs: this.options.pipTimeoutMs,
        maxFileBytes: this.options.maxFileBytes,
        maxImportBytes: this.options.maxImportBytes,
        python: this.options.python || null,
        pipIndexUrl: this.options.pipIndexUrl || null,
      },
    }
  }

  // ---------------------------------------------------------------------
  // Request creation
  // ---------------------------------------------------------------------

  async resolveRequestTarget(rawTarget, needsPython) {
    const base = normalizeTargetShape(rawTarget, 'target')
    let python = base.python
    let platform = base.platform
    let implementation = base.implementation
    let abi = base.abi
    if (needsPython) {
      if (!python) {
        const detected = await detectPythonVersion(pythonCandidates(this.options.python))
        if (!detected) {
          throw new TransferError(
            'Python 条目需要目标环境：请传入 targetPython（如 "3.12"），并确认本机或参数能确定 targetPlatform（如 "win_amd64"）。',
            { code: 'missing-target' },
          )
        }
        python = detected.version
      }
      if (!platform) {
        platform = defaultPipPlatform()
        if (!platform) {
          throw new TransferError('无法从当前机器推断 pip 平台标签，请传入 targetPlatform（如 "win_amd64"）。', {
            code: 'missing-target',
          })
        }
      }
      if (!implementation) implementation = 'cp'
      if (!abi) abi = defaultAbi(python)
    }
    return { python, platform, implementation, abi }
  }

  mergeItemTarget(globalTarget, rawTarget, label) {
    if (rawTarget === undefined || rawTarget === null) return globalTarget
    const extra = normalizeTargetShape(rawTarget, `${label}.target`)
    const merged = {
      python: extra.python ?? globalTarget.python,
      platform: extra.platform ?? globalTarget.platform,
      implementation: extra.implementation ?? globalTarget.implementation,
      abi: extra.abi ?? (extra.python ? defaultAbi(extra.python) : globalTarget.abi),
    }
    if (!merged.python || !merged.platform || !merged.implementation || !merged.abi) {
      throw new TransferError(`${label}：目标环境不完整（需要 python/platform/implementation/abi）`, { code: 'invalid-target' })
    }
    return merged
  }

  normalizeRequestItem(raw, index, globalTarget, fallbackIndexUrl) {
    const label = `items[${index}]`
    if (!isPlainObject(raw)) throw new TransferError(`${label} 必须是对象`, { code: 'invalid-item' })
    const kind = normalizeKind(raw.kind, raw)
    const reason = cleanText(raw.reason, 500, `${label}.reason`)
    if (kind === 'python') {
      let requirements = []
      if (raw.requirements !== undefined && raw.requirements !== null) {
        const list = Array.isArray(raw.requirements) ? raw.requirements : [raw.requirements]
        if (list.length === 0 || list.length > MAX_REQUIREMENTS) {
          throw new TransferError(`${label}：requirements 必须包含 1–${MAX_REQUIREMENTS} 项`, { code: 'invalid-requirement' })
        }
        const seen = new Set()
        for (const requirement of list) {
          const normalized = normalizeRequirement(requirement)
          if (!seen.has(normalized)) {
            seen.add(normalized)
            requirements.push(normalized)
          }
        }
      } else {
        const baseName = cleanText(raw.name ?? raw.package, 200, `${label}.name`)
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(baseName)) {
          throw new TransferError(`${label}：Python 条目需要 name 或 requirements`, { code: 'invalid-requirement' })
        }
        let requirement = baseName
        if (raw.version !== undefined && raw.version !== null && String(raw.version).trim() !== '') {
          const version = cleanText(String(raw.version), 80, `${label}.version`)
          if (!/^[A-Za-z0-9._*+!-]+$/.test(version)) {
            throw new TransferError(`${label}.version 格式无效`, { code: 'invalid-requirement' })
          }
          requirement += `==${version}`
        } else if (raw.spec !== undefined && raw.spec !== null && String(raw.spec).trim() !== '') {
          requirement += cleanText(String(raw.spec), 200, `${label}.spec`)
        }
        requirements.push(normalizeRequirement(requirement))
      }
      const target = this.mergeItemTarget(globalTarget, raw.target, label)
      const indexUrlInput = raw.indexUrl ?? fallbackIndexUrl
      const indexUrl = indexUrlInput ? normalizeHttpsUrl(indexUrlInput, `${label}.indexUrl`) : null
      const item = {
        id: `item-${index + 1}`,
        kind: 'python',
        name: cleanText(raw.name, 160, `${label}.name`) || requirementName(requirements[0]),
        requirements,
        target,
        reason,
      }
      if (indexUrl) item.indexUrl = indexUrl
      return item
    }
    const url = normalizeHttpsUrl(raw.url, `${label}.url`)
    const filename = sanitizeFilename(
      cleanText(raw.filename, 200, `${label}.filename`) || filenameFromUrl(url),
      'resource.bin',
    )
    return {
      id: `item-${index + 1}`,
      kind: 'url',
      name: cleanText(raw.name, 160, `${label}.name`) || filename,
      url,
      filename,
      sha256: normalizeSha256(raw.sha256, `${label}.sha256`),
      reason,
    }
  }

  async createRequest(input = {}) {
    if (!isPlainObject(input)) throw new TransferError('请求参数必须是对象', { code: 'invalid-input' })
    const rawItems = input.items
    if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > MAX_REQUEST_ITEMS) {
      throw new TransferError(`items 必须包含 1–${MAX_REQUEST_ITEMS} 个资源条目`, { code: 'invalid-input' })
    }
    const kinds = rawItems.map((raw, index) => {
      if (!isPlainObject(raw)) throw new TransferError(`items[${index}] 必须是对象`, { code: 'invalid-input' })
      return normalizeKind(raw.kind, raw)
    })
    const needsPython = kinds.includes('python')
    const targetInput = isPlainObject(input.target) ? input.target : targetFromFlatInput(input)
    const globalTarget = await this.resolveRequestTarget(targetInput, needsPython)
    const items = rawItems.map((raw, index) =>
      this.normalizeRequestItem(raw, index, globalTarget, input.indexUrl))
    const fallbackTitle = items.slice(0, 3).map((item) => item.name).join(' + ')
    const title = cleanText(input.title, 160, 'title') || fallbackTitle.slice(0, 160) || '离线资源请求'
    const note = cleanText(input.note, 4000, 'note')
    const origin = {
      dshVersion: this.runtime.dshVersion,
      platform: process.platform,
      arch: process.arch,
    }
    if (typeof input.sessionId === 'string' && input.sessionId.trim() !== '') {
      origin.sessionId = input.sessionId.trim().slice(0, 160)
    }
    const manifest = validateRequestManifest({
      schema: REQUEST_SCHEMA,
      id: createId('req'),
      createdAt: nowIso(),
      title,
      note,
      generator: { name: PLUGIN_NAME, version: TOOL_VERSION },
      target: globalTarget,
      items,
      origin,
    })
    return this.writeRequestBundle(manifest)
  }

  writeRequestBundle(manifest) {
    const requestDir = path.join(this.paths.requestsDir, manifest.id)
    ensureDir(requestDir)
    const zipFileName = requestZipFileName(manifest.id)
    writeJsonFile(path.join(requestDir, 'manifest.json'), manifest)
    writeTextFile(path.join(requestDir, 'files.txt'), renderFilesTxt(manifest))
    writeTextFile(path.join(requestDir, 'README.md'), renderRequestReadme(manifest, { requestZipName: zipFileName }))
    for (const [name, data] of Object.entries(getScriptAssets())) {
      writeFileAtomic(path.join(requestDir, name), data)
    }
    const zipPath = path.join(this.paths.outboxDir, zipFileName)
    const archive = zipDirectory(requestDir, zipPath, { prefix: zipFileName.replace(/\.zip$/i, '') })
    return {
      id: manifest.id,
      title: manifest.title,
      createdAt: manifest.createdAt,
      itemCount: manifest.items.length,
      target: manifest.target,
      items: manifest.items.map((item) => ({ id: item.id, kind: item.kind, name: item.name })),
      requestDir,
      zipPath,
      zipFileName,
      zipBytes: archive.bytes,
      inboxDir: this.paths.inboxDir,
    }
  }

  // ---------------------------------------------------------------------
  // Import (both directions)
  // ---------------------------------------------------------------------

  readCandidate(manifestPath, baseDir, depth, viaDownloaded, candidates, invalid) {
    let stat
    try {
      stat = fs.lstatSync(manifestPath)
    } catch {
      return
    }
    if (!stat.isFile()) return
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^\ufeff/, ''))
      if (manifest?.schema !== REQUEST_SCHEMA && manifest?.schema !== RESULT_SCHEMA) {
        invalid.push(`${manifestPath}：不支持的清单格式`)
        return
      }
      if (candidates.some((candidate) => candidate.manifestPath === manifestPath)) return
      candidates.push({ manifestPath, baseDir, depth, viaDownloaded, schema: manifest.schema, manifest })
    } catch (error) {
      invalid.push(`${manifestPath}：${error.message}`)
    }
  }

  scanBundleCandidates(scanDir) {
    const candidates = []
    const invalid = []
    const consider = (base) => {
      this.readCandidate(path.join(base, 'manifest.json'), base, this.depthOf(scanDir, base), false, candidates, invalid)
      const downloaded = path.join(base, 'downloaded')
      this.readCandidate(path.join(downloaded, 'manifest.json'), downloaded, this.depthOf(scanDir, downloaded), true, candidates, invalid)
    }
    consider(scanDir)
    let children = []
    try {
      children = fs.readdirSync(scanDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules')
        .sort((left, right) => left.name.localeCompare(right.name))
        .slice(0, 80)
    } catch {
      children = []
    }
    for (const child of children) {
      consider(path.join(scanDir, child.name))
    }
    return { candidates, invalid }
  }

  depthOf(root, target) {
    const relative = path.relative(root, target)
    if (relative === '') return 0
    return relative.split(path.sep).length
  }

  pickUniqueShallowest(list, label) {
    const sorted = [...list].sort((left, right) =>
      left.depth - right.depth || left.manifestPath.localeCompare(right.manifestPath))
    const minimum = sorted[0].depth
    const top = sorted.filter((candidate) => candidate.depth === minimum)
    if (top.length > 1) {
      throw new TransferError(`发现多个${label}，请在导入路径中直接指定其中一个：${top.map((item) => item.manifestPath).join('；')}`, {
        code: 'ambiguous-bundle',
      })
    }
    return top[0]
  }

  chooseCandidate(candidates, invalid, sourceName) {
    if (candidates.length === 0) {
      const detail = invalid.length > 0 ? `：${invalid.slice(0, 3).join('；')}` : ''
      throw new TransferError(`没有找到有效的请求或结果包（需要 manifest.json）${detail}`, { code: 'bundle-not-found' })
    }
    const results = candidates.filter((candidate) => candidate.schema === RESULT_SCHEMA)
    const requests = candidates.filter((candidate) => candidate.schema === REQUEST_SCHEMA)
    const nestedResult = results.filter((candidate) => candidate.viaDownloaded)
    if (nestedResult.length > 0) return this.pickUniqueShallowest(nestedResult, '下载结果')
    const lowerName = sourceName.toLowerCase()
    if (lowerName.includes('result') && results.length > 0) return this.pickUniqueShallowest(results, '结果包')
    if (lowerName.includes('request') && requests.length > 0) return this.pickUniqueShallowest(requests, '请求包')
    const root = candidates.filter((candidate) => candidate.depth === 0)
    if (root.length === 1) return root[0]
    if (candidates.length === 1) return candidates[0]
    if (results.length > 0 && requests.length === 0) return this.pickUniqueShallowest(results, '结果包')
    if (requests.length > 0 && results.length === 0) return this.pickUniqueShallowest(requests, '请求包')
    const detail = candidates.slice(0, 6).map((candidate) => candidate.manifestPath).join('；')
    throw new TransferError(`目录中包含多个请求/结果包，无法确定要导入哪一个，请直接指定具体路径：${detail}`, {
      code: 'ambiguous-bundle',
    })
  }

  async locateBundle(sourcePath) {
    const text = cleanQuotedPath(sourcePath)
    if (text === '') throw new TransferError('请提供要导入的目录或 ZIP 文件路径', { code: 'invalid-input' })
    const resolved = path.resolve(this.expandPath(text))
    let stat
    try {
      stat = fs.statSync(resolved)
    } catch {
      throw new TransferError(`导入路径不存在：${resolved}`, { code: 'path-not-found' })
    }
    let tempDir = null
    try {
      let scanDir
      if (stat.isDirectory()) {
        scanDir = resolved
      } else if (stat.isFile()) {
        let signature = Buffer.alloc(0)
        try {
          const fd = fs.openSync(resolved, 'r')
          try {
            signature = Buffer.alloc(4)
            fs.readSync(fd, signature, 0, 4, 0)
          } finally {
            fs.closeSync(fd)
          }
        } catch {
          signature = Buffer.alloc(0)
        }
        if (signature.length < 4 || signature[0] !== 0x50 || signature[1] !== 0x4b) {
          throw new TransferError(`导入文件不是 ZIP 压缩包，也不是目录：${resolved}`, { code: 'invalid-bundle' })
        }
        tempDir = fs.mkdtempSync(path.join(this.paths.tmpDir, 'import-'))
        await extractZip(resolved, tempDir, {
          maxTotalBytes: this.options.maxImportBytes,
          maxFileBytes: this.options.maxFileBytes,
          maxEntries: 20_000,
        })
        scanDir = tempDir
      } else {
        throw new TransferError(`导入路径既不是文件也不是目录：${resolved}`, { code: 'invalid-bundle' })
      }
      const { candidates, invalid } = this.scanBundleCandidates(scanDir)
      const chosen = this.chooseCandidate(candidates, invalid, path.basename(resolved))
      const meta = { importedFrom: path.basename(resolved), sourcePath: resolved }
      if (chosen.schema === RESULT_SCHEMA) {
        return await this.importResultBundle(chosen.manifest, chosen.baseDir, meta)
      }
      return await this.importRequestBundle(chosen.manifest, meta)
    } finally {
      if (tempDir !== null) {
        try {
          fs.rmSync(tempDir, { recursive: true, force: true })
        } catch {
          // Best-effort temporary directory cleanup.
        }
      }
    }
  }

  recordPath(requestId) {
    return path.join(this.paths.workDir, normalizeId(requestId, '请求编号'), 'record.json')
  }

  readWorkRecord(requestId) {
    const file = this.recordPath(requestId)
    if (!fs.existsSync(file)) {
      throw new TransferError(`请求 ${requestId} 尚未导入。请先在“联网设备”标签页导入对应的请求包。`, { code: 'request-not-imported' })
    }
    const record = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\ufeff/, ''))
    if (!isPlainObject(record) || !isPlainObject(record.request)) {
      throw new TransferError(`请求记录损坏：${file}`, { code: 'invalid-record' })
    }
    return record
  }

  async importRequestBundle(manifest, meta = {}) {
    const canonical = validateRequestManifest(manifest)
    const digest = digestRequest(canonical)
    const recordFile = this.recordPath(canonical.id)
    if (fs.existsSync(recordFile)) {
      const existing = this.readWorkRecord(canonical.id)
      if (existing.requestDigest === digest) {
        return {
          type: 'request',
          requestId: canonical.id,
          title: canonical.title,
          itemCount: canonical.items.length,
          alreadyImported: true,
          needsProcessing: true,
        }
      }
      throw new TransferError(`请求编号 ${canonical.id} 已导入，但内容不同；请让离线端重新生成请求包。`, {
        code: 'request-collision',
      })
    }
    ensureDir(path.dirname(recordFile))
    const record = {
      request: canonical,
      requestDigest: digest,
      importedAt: nowIso(),
      importedFrom: typeof meta.importedFrom === 'string' ? meta.importedFrom.slice(0, 200) : '',
      result: null,
      resultZip: null,
      lastError: null,
      processedAt: null,
    }
    writeJsonFile(recordFile, record)
    return {
      type: 'request',
      requestId: canonical.id,
      title: canonical.title,
      itemCount: canonical.items.length,
      alreadyImported: false,
      needsProcessing: true,
    }
  }

  async importResultBundle(manifest, baseDir, meta = {}) {
    const canonical = await validateResultManifest(manifest, { baseDir })
    const finalDir = path.join(this.paths.downloadsDir, canonical.requestId, canonical.id)
    if (fs.existsSync(finalDir)) {
      let existingId = ''
      try {
        const existing = JSON.parse(fs.readFileSync(path.join(finalDir, 'manifest.json'), 'utf8').replace(/^\ufeff/, ''))
        existingId = String(existing?.id ?? '')
      } catch {
        existingId = ''
      }
      if (existingId !== canonical.id) {
        throw new TransferError(`结果目录冲突：${finalDir}`, { code: 'result-collision' })
      }
      return {
        type: 'result',
        requestId: canonical.requestId,
        resultId: canonical.id,
        title: canonical.requestTitle,
        status: canonical.status,
        summary: canonical.summary,
        alreadyImported: true,
        localPath: finalDir,
      }
    }
    const tempDir = fs.mkdtempSync(path.join(this.paths.tmpDir, 'received-'))
    try {
      for (const item of canonical.items) {
        for (const file of item.files) {
          const source = path.resolve(baseDir, ...file.path.split('/'))
          const destination = path.join(tempDir, ...file.path.split('/'))
          ensureDir(path.dirname(destination))
          fs.copyFileSync(source, destination)
        }
      }
      writeJsonFile(path.join(tempDir, 'manifest.json'), canonical)
      writeJsonFile(path.join(tempDir, 'import.json'), {
        importedAt: nowIso(),
        importedFrom: typeof meta.importedFrom === 'string' ? meta.importedFrom.slice(0, 200) : '',
      })
      ensureDir(path.dirname(finalDir))
      fs.renameSync(tempDir, finalDir)
    } catch (error) {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true })
      } catch {
        // Best-effort cleanup.
      }
      if (error?.code === 'EEXIST' || error?.code === 'ENOTEMPTY') {
        throw new TransferError(`结果目录 ${finalDir} 已存在，无法导入`, { code: 'result-collision' })
      }
      throw error
    }
    return {
      type: 'result',
      requestId: canonical.requestId,
      resultId: canonical.id,
      title: canonical.requestTitle,
      status: canonical.status,
      summary: canonical.summary,
      alreadyImported: false,
      localPath: finalDir,
    }
  }

  inboxEntries() {
    let entries
    try {
      entries = fs.readdirSync(this.paths.inboxDir, { withFileTypes: true })
    } catch {
      return []
    }
    const result = []
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      let stat
      try {
        stat = fs.statSync(path.join(this.paths.inboxDir, entry.name))
      } catch {
        continue
      }
      const isDir = stat.isDirectory()
      const isZip = stat.isFile() && entry.name.toLowerCase().endsWith('.zip')
      if (!isDir && !isZip) continue
      result.push({
        name: entry.name,
        path: path.join(this.paths.inboxDir, entry.name),
        entryType: isDir ? 'directory' : 'file',
        size: isDir ? null : stat.size,
        mtime: stat.mtime.toISOString(),
      })
    }
    return result.sort((left, right) => right.mtime.localeCompare(left.mtime))
  }

  async importInbox() {
    const imports = []
    const errors = []
    for (const entry of this.inboxEntries()) {
      try {
        imports.push(await this.locateBundle(entry.path))
      } catch (error) {
        errors.push({ name: entry.name, path: entry.path, error: String(error?.message ?? error) })
      }
    }
    return { imports, errors }
  }

  // ---------------------------------------------------------------------
  // Online processing
  // ---------------------------------------------------------------------

  async downloadUrl(url, destination, expectedSha256) {
    if (typeof this.fetchImpl !== 'function') {
      throw new TransferError('当前环境没有可用的 fetch 实现，无法下载资源', { code: 'fetch-unavailable' })
    }
    ensureDir(path.dirname(destination))
    const temp = `${destination}.part`
    let lastError = null
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      let retryable = true
      try {
        const response = await this.fetchImpl(url, {
          redirect: 'follow',
          signal: AbortSignal.timeout(this.options.downloadTimeoutMs),
          headers: { 'user-agent': `${PLUGIN_NAME}/${TOOL_VERSION}` },
        })
        if (!response.ok) {
          const error = new TransferError(`HTTP ${response.status} ${response.statusText ?? ''}`.trim(), { code: 'http-error' })
          error.retryable = response.status >= 500 || response.status === 408 || response.status === 429
          throw error
        }
        const headerLength = Number(response.headers?.get?.('content-length'))
        if (Number.isFinite(headerLength) && headerLength > this.options.maxFileBytes) {
          const error = new TransferError(`远程文件大小 ${formatBytes(headerLength)} 超过上限 ${formatBytes(this.options.maxFileBytes)}`, {
            code: 'file-too-large',
          })
          error.retryable = false
          throw error
        }
        if (!response.body) throw new TransferError('远程响应没有正文', { code: 'empty-response' })
        const hash = crypto.createHash('sha256')
        let bytes = 0
        const maxFileBytes = this.options.maxFileBytes
        const meter = new Transform({
          transform(chunk, _encoding, callback) {
            bytes += chunk.length
            if (bytes > maxFileBytes) {
              const error = new TransferError(`文件超过下载大小上限 ${formatBytes(maxFileBytes)}`, {
                code: 'file-too-large',
              })
              error.retryable = false
              callback(error)
              return
            }
            hash.update(chunk)
            callback(null, chunk)
          },
        })
        const source = Readable.fromWeb(response.body)
        await pipeline(source, meter, fs.createWriteStream(temp))
        const digest = hash.digest('hex')
        if (expectedSha256 !== null && expectedSha256 !== undefined && digest !== expectedSha256) {
          const error = new TransferError(`SHA-256 不匹配：期望 ${expectedSha256}，实际 ${digest}`, {
            code: 'checksum-mismatch',
          })
          error.retryable = false
          throw error
        }
        fs.renameSync(temp, destination)
        return { bytes, sha256: digest }
      } catch (error) {
        retryable = retryable && error?.retryable !== false
        lastError = error
        try {
          fs.rmSync(temp, { force: true })
        } catch {
          // Best-effort temp cleanup.
        }
        if (!retryable || attempt === 3) break
        await sleep(300 * attempt)
      }
    }
    const message = String(lastError?.message ?? lastError ?? '未知错误')
    throw new TransferError(`下载失败（最多尝试 3 次）：${message}`, {
      code: typeof lastError?.code === 'string' ? lastError.code : 'download-failed',
    })
  }

  async listArtifactFiles(baseDir, artifactDir) {
    const files = []
    const walk = async (absoluteDir, relativeDir) => {
      let items
      try {
        items = fs.readdirSync(absoluteDir, { withFileTypes: true })
      } catch {
        return
      }
      items.sort((left, right) => left.name.localeCompare(right.name))
      for (const item of items) {
        const absolute = path.join(absoluteDir, item.name)
        if (item.isDirectory()) {
          await walk(absolute, relativeDir ? `${relativeDir}/${item.name}` : item.name)
        } else if (item.isFile()) {
          const stat = fs.lstatSync(absolute)
          files.push({
            path: toPosix(path.relative(baseDir, absolute)),
            filename: item.name,
            bytes: stat.size,
            sha256: await sha256File(absolute),
          })
        }
      }
    }
    await walk(artifactDir, '')
    return files
  }

  async runPipDownload(item, destination) {
    const pip = await detectPip(pythonCandidates(this.options.python))
    if (!pip) {
      throw new TransferError('联网电脑上未找到可用的 Python 3 与 pip。请安装 Python，或在配置中用 python 指定解释器路径。', {
        code: 'python-unavailable',
      })
    }
    const args = [
      ...pip.candidate.prefix,
      '-m', 'pip', 'download',
      '--dest', destination,
      '--only-binary=:all:',
      '--platform', item.target.platform,
      '--python-version', item.target.python,
      '--implementation', item.target.implementation,
      '--abi', item.target.abi,
      '--disable-pip-version-check',
      '--no-input',
      '--progress-bar', 'off',
    ]
    if (item.indexUrl || this.options.pipIndexUrl) {
      args.push('--index-url', item.indexUrl || this.options.pipIndexUrl)
    }
    args.push(...item.requirements)
    const result = await runProcess(pip.candidate.command, args, {
      timeoutMs: this.options.pipTimeoutMs,
      maxOutputBytes: 2 * 1024 * 1024,
    })
    if (result.code !== 0) {
      throw new TransferError(
        `pip download 失败${result.timedOut ? '（超时）' : ''}（退出码 ${result.code ?? 'null'}）：${tailLines(result.output) || '没有输出'}`,
        { code: 'pip-failed' },
      )
    }
  }

  async executeProcess(requestId, job) {
    const record = this.readWorkRecord(requestId)
    const request = record.request
    let buildDir = fs.mkdtempSync(path.join(this.paths.tmpDir, 'result-'))
    let tempZip = null
    try {
      ensureDir(path.join(buildDir, 'payload'))
      const resultItems = []
      job.progress.total = request.items.length
      for (const item of request.items) {
        job.progress.current = `${item.id} · ${item.name}`
        pushLog(job, `处理 ${item.id}：${item.name}`)
        let entry = null
        const itemDir = path.join(buildDir, 'payload', item.id)
        try {
          if (item.kind === 'python') {
            const pythonDir = path.join(itemDir, 'python')
            ensureDir(pythonDir)
            await this.runPipDownload(item, pythonDir)
            const files = await this.listArtifactFiles(buildDir, pythonDir)
            if (files.length === 0) {
              throw new TransferError('pip 报告成功，但没有下载到任何文件', { code: 'pip-empty' })
            }
            entry = {
              id: item.id,
              kind: 'python',
              name: item.name,
              status: 'downloaded',
              error: null,
              files,
              requirements: item.requirements,
              target: item.target,
              install: {
                type: 'python-offline',
                requirements: item.requirements,
                findLinks: files[0].path.split('/').slice(0, -1).join('/'),
              },
            }
          } else {
            ensureDir(itemDir)
            const filename = sanitizeFilename(item.filename, 'resource.bin')
            const destination = path.join(itemDir, filename)
            const downloaded = await this.downloadUrl(item.url, destination, item.sha256)
            entry = {
              id: item.id,
              kind: 'url',
              name: item.name,
              status: 'downloaded',
              error: null,
              files: [{
                path: toPosix(path.relative(buildDir, destination)),
                filename,
                bytes: downloaded.bytes,
                sha256: downloaded.sha256,
              }],
            }
          }
          pushLog(job, `完成 ${item.id}：${entry.files.length} 个文件`)
        } catch (error) {
          try {
            fs.rmSync(itemDir, { recursive: true, force: true })
          } catch {
            // Best-effort cleanup of a failed item.
          }
          const message = String(error?.message ?? error)
          entry = {
            id: item.id,
            kind: item.kind,
            name: item.name,
            status: 'failed',
            error: message.slice(0, 1600),
            files: [],
          }
          if (item.kind === 'python') {
            entry.requirements = item.requirements
            entry.target = item.target
          }
          pushLog(job, `失败 ${item.id}：${message.slice(0, 300)}`)
        }
        resultItems.push(entry)
        job.progress.done += 1
      }
      const downloaded = resultItems.filter((item) => item.status === 'downloaded').length
      const failed = resultItems.length - downloaded
      const status = failed === 0 ? 'complete' : downloaded > 0 ? 'partial' : 'failed'
      const result = {
        schema: RESULT_SCHEMA,
        id: createId('res'),
        requestId: request.id,
        requestTitle: request.title,
        createdAt: nowIso(),
        status,
        producer: {
          kind: 'dsh-plugin',
          name: PLUGIN_NAME,
          version: TOOL_VERSION,
          platform: process.platform,
          arch: process.arch,
          dshVersion: this.runtime.dshVersion,
        },
        items: resultItems,
        summary: { total: resultItems.length, downloaded, failed },
        errors: [],
      }
      writeJsonFile(path.join(buildDir, 'manifest.json'), result)
      writeTextFile(path.join(buildDir, 'README.md'), renderResultReadme(result))
      writeTextFile(path.join(buildDir, 'files.txt'), renderResultFilesTxt(result))
      tempZip = path.join(this.paths.tmpDir, `result-${request.id}-${crypto.randomBytes(4).toString('hex')}.zip`)
      zipDirectory(buildDir, tempZip, { prefix: resultZipFileName(request.id).replace(/\.zip$/i, '') })
      const resultDir = path.join(this.paths.workDir, request.id, 'result')
      if (fs.existsSync(resultDir)) fs.rmSync(resultDir, { recursive: true, force: true })
      ensureDir(path.dirname(resultDir))
      fs.renameSync(buildDir, resultDir)
      buildDir = null
      const zipName = resultZipFileName(request.id)
      const zipPath = path.join(this.paths.outboxDir, zipName)
      fs.renameSync(tempZip, zipPath)
      tempZip = null
      record.result = result
      record.resultZip = toPosix(path.relative(this.storageDir, zipPath))
      record.lastError = null
      record.processedAt = nowIso()
      writeJsonFile(this.recordPath(request.id), record)
      return {
        requestId: request.id,
        resultId: result.id,
        status: result.status,
        summary: result.summary,
        zipFileName: zipName,
        zipPath,
      }
    } finally {
      if (buildDir !== null && fs.existsSync(buildDir)) {
        try {
          fs.rmSync(buildDir, { recursive: true, force: true })
        } catch {
          // Best-effort cleanup.
        }
      }
      if (tempZip !== null) {
        try {
          fs.rmSync(tempZip, { force: true })
        } catch {
          // Best-effort cleanup.
        }
      }
    }
  }

  publicJob(job) {
    return jobSnapshot(job)
  }

  startProcess(requestId, { force = false } = {}) {
    const id = normalizeId(requestId, '请求编号')
    const record = this.readWorkRecord(id)
    const resultZip = typeof record.resultZip === 'string' ? path.resolve(this.storageDir, record.resultZip) : null
    if (
      !force
      && record.result
      && record.result.status === 'complete'
      && record.resultZip
      && fs.existsSync(resultZip)
    ) {
      const timestamp = nowIso()
      const reused = {
        id: `job-reused-${id}`,
        kind: 'process',
        requestId: id,
        status: 'succeeded',
        startedAt: timestamp,
        finishedAt: timestamp,
        progress: { done: record.result.summary.total, total: record.result.summary.total, current: '' },
        error: null,
        result: {
          requestId: id,
          resultId: record.result.id,
          status: record.result.status,
          summary: record.result.summary,
          zipFileName: resultZipFileName(id),
          zipPath: resultZip,
        },
        logs: ['已有完整结果，未重新下载。'],
        reused: true,
      }
      return { job: jobSnapshot(reused), done: Promise.resolve(jobSnapshot(reused)) }
    }
    const activeId = this.activeJobs.get(id)
    if (activeId) {
      const active = this.jobs.get(activeId)
      return { job: jobSnapshot(active), done: active.promise.then(() => jobSnapshot(active)) }
    }
    this.jobCounter += 1
    const job = {
      id: `job-${Date.now()}-${this.jobCounter}`,
      kind: 'process',
      requestId: id,
      status: 'running',
      startedAt: nowIso(),
      finishedAt: null,
      progress: { done: 0, total: record.request.items.length, current: '' },
      error: null,
      result: null,
      logs: [],
      reused: false,
      promise: null,
    }
    this.jobs.set(job.id, job)
    this.activeJobs.set(id, job.id)
    const run = this.executeProcess(id, job)
    job.promise = run
      .then((final) => {
        job.status = 'succeeded'
        job.result = final
        job.progress.current = ''
      })
      .catch((error) => {
        job.status = 'failed'
        job.error = String(error?.message ?? error).slice(0, 2000)
        job.progress.current = ''
        pushLog(job, `处理失败：${job.error}`)
        try {
          const current = this.readWorkRecord(id)
          current.lastError = job.error
          writeJsonFile(this.recordPath(id), current)
        } catch {
          // The failure is already recorded on the in-memory job.
        }
      })
      .finally(() => {
        job.finishedAt = nowIso()
        this.activeJobs.delete(id)
        this.trimJobs()
      })
    return { job: jobSnapshot(job), done: job.promise.then(() => jobSnapshot(job)) }
  }

  trimJobs() {
    if (this.jobs.size <= MAX_JOBS) return
    const removable = [...this.jobs.values()]
      .filter((job) => job.status !== 'running')
      .sort((left, right) => String(left.finishedAt ?? '').localeCompare(String(right.finishedAt ?? '')))
    for (const job of removable) {
      if (this.jobs.size <= MAX_JOBS) break
      this.jobs.delete(job.id)
    }
  }

  recentJobs(limit = 20) {
    return [...this.jobs.values()]
      .sort((left, right) => String(right.startedAt).localeCompare(String(left.startedAt)))
      .slice(0, limit)
      .map(jobSnapshot)
  }

  // ---------------------------------------------------------------------
  // State for UI and agent status
  // ---------------------------------------------------------------------

  readReceivedMeta(resultDir, manifest) {
    let meta = null
    try {
      meta = JSON.parse(fs.readFileSync(path.join(resultDir, 'import.json'), 'utf8').replace(/^\ufeff/, ''))
    } catch {
      meta = null
    }
    return {
      receivedAt: typeof meta?.importedAt === 'string' ? meta.importedAt : manifest.createdAt,
      importedFrom: typeof meta?.importedFrom === 'string' ? meta.importedFrom : '',
    }
  }

  buildReceivedRecord(manifest, resultDir) {
    const meta = this.readReceivedMeta(resultDir, manifest)
    const items = manifest.items.map((item) => {
      const files = item.files.map((file) => {
        const localPath = path.resolve(resultDir, ...file.path.split('/'))
        return {
          path: file.path,
          filename: file.filename,
          bytes: file.bytes,
          sha256: file.sha256,
          localPath,
          exists: fs.existsSync(localPath),
        }
      })
      let installCommand = null
      if (item.kind === 'python' && item.status === 'downloaded' && files.length > 0) {
        const directories = [...new Set(files.map((file) => path.dirname(file.localPath)))]
        const flags = directories.map((directory) => `--find-links ${quoteArg(directory)}`).join(' ')
        const requirements = Array.isArray(item.requirements) && item.requirements.length > 0
          ? item.requirements
          : item.files.map((file) => file.path)
        installCommand = `python -m pip install --no-index ${flags} ${requirements.map(quoteArg).join(' ')}`
      }
      return {
        id: item.id,
        kind: item.kind,
        name: item.name,
        status: item.status,
        error: item.error,
        requirements: item.requirements ?? null,
        target: item.target ?? null,
        install: item.install ?? null,
        installCommand,
        files,
      }
    })
    return {
      requestId: manifest.requestId,
      resultId: manifest.id,
      title: manifest.requestTitle,
      status: manifest.status,
      summary: manifest.summary,
      createdAt: manifest.createdAt,
      receivedAt: meta.receivedAt,
      importedFrom: meta.importedFrom,
      producer: manifest.producer,
      localPath: resultDir,
      items,
    }
  }

  scanReceived() {
    const received = []
    let requestDirs
    try {
      requestDirs = fs.readdirSync(this.paths.downloadsDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
    } catch {
      return received
    }
    for (const requestEntry of requestDirs) {
      const requestDir = path.join(this.paths.downloadsDir, requestEntry.name)
      let resultDirs
      try {
        resultDirs = fs.readdirSync(requestDir, { withFileTypes: true }).filter((entry) => entry.isDirectory())
      } catch {
        continue
      }
      for (const resultEntry of resultDirs) {
        const resultDir = path.join(requestDir, resultEntry.name)
        const manifestFile = path.join(resultDir, 'manifest.json')
        if (!fs.existsSync(manifestFile)) continue
        try {
          const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8').replace(/^\ufeff/, ''))
          if (manifest?.schema !== RESULT_SCHEMA) continue
          received.push(this.buildReceivedRecord(manifest, resultDir))
        } catch (error) {
          this.logger?.warn?.(`offline-transfer: 跳过损坏的结果目录 ${resultDir}: ${error.message}`)
        }
      }
    }
    return received.sort((left, right) => String(right.receivedAt).localeCompare(String(left.receivedAt)))
  }

  scanLocalRequests(received) {
    const result = []
    let directories
    try {
      directories = fs.readdirSync(this.paths.requestsDir, { withFileTypes: true }).filter((entry) => entry.isDirectory())
    } catch {
      return result
    }
    for (const entry of directories) {
      const requestDir = path.join(this.paths.requestsDir, entry.name)
      const manifestFile = path.join(requestDir, 'manifest.json')
      if (!fs.existsSync(manifestFile)) continue
      try {
        const manifest = validateRequestManifest(JSON.parse(fs.readFileSync(manifestFile, 'utf8').replace(/^\ufeff/, '')))
        const zipFileName = requestZipFileName(manifest.id)
        const zipPath = path.join(this.paths.outboxDir, zipFileName)
        const matched = received.filter((item) => item.requestId === manifest.id)
        result.push({
          id: manifest.id,
          title: manifest.title,
          createdAt: manifest.createdAt,
          itemCount: manifest.items.length,
          kinds: [...new Set(manifest.items.map((item) => item.kind))],
          items: manifest.items.map((item) => ({ id: item.id, kind: item.kind, name: item.name })),
          zipFileName,
          zipPath,
          zipExists: fs.existsSync(zipPath),
          zipBytes: fs.existsSync(zipPath) ? fs.statSync(zipPath).size : null,
          receivedCount: matched.length,
          latestReceived: matched.length > 0 ? {
            resultId: matched[0].resultId,
            status: matched[0].status,
            receivedAt: matched[0].receivedAt,
          } : null,
          requestDir,
        })
      } catch (error) {
        this.logger?.warn?.(`offline-transfer: 跳过无效的请求目录 ${requestDir}: ${error.message}`)
      }
    }
    return result.sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)))
  }

  scanWorkRequests() {
    const result = []
    let directories
    try {
      directories = fs.readdirSync(this.paths.workDir, { withFileTypes: true }).filter((entry) => entry.isDirectory())
    } catch {
      return result
    }
    for (const entry of directories) {
      const recordFile = path.join(this.paths.workDir, entry.name, 'record.json')
      if (!fs.existsSync(recordFile)) continue
      try {
        const record = JSON.parse(fs.readFileSync(recordFile, 'utf8').replace(/^\ufeff/, ''))
        const request = validateRequestManifest(record.request)
        const activeJobId = this.activeJobs.get(request.id)
        const activeJob = activeJobId ? this.jobs.get(activeJobId) : null
        let status = 'imported'
        if (activeJob && activeJob.status === 'running') status = 'processing'
        else if (record.result) status = record.result.status
        else if (record.lastError) status = 'error'
        const zipPath = typeof record.resultZip === 'string' ? path.resolve(this.storageDir, record.resultZip) : null
        result.push({
          id: request.id,
          title: request.title,
          createdAt: request.createdAt,
          importedAt: record.importedAt,
          importedFrom: record.importedFrom ?? '',
          itemCount: request.items.length,
          kinds: [...new Set(request.items.map((item) => item.kind))],
          items: request.items.map((item) => ({ id: item.id, kind: item.kind, name: item.name })),
          status,
          error: record.lastError ?? null,
          jobId: activeJob?.id ?? null,
          result: record.result ? {
            id: record.result.id,
            status: record.result.status,
            createdAt: record.result.createdAt,
            summary: record.result.summary,
            zipFileName: resultZipFileName(request.id),
            zipPath,
            zipExists: zipPath !== null && fs.existsSync(zipPath),
            items: record.result.items.map((item) => ({
              id: item.id,
              name: item.name,
              kind: item.kind,
              status: item.status,
              error: item.error,
            })),
          } : null,
        })
      } catch (error) {
        this.logger?.warn?.(`offline-transfer: 跳过无效的工作记录 ${recordFile}: ${error.message}`)
      }
    }
    return result.sort((left, right) => String(right.importedAt).localeCompare(String(left.importedAt)))
  }

  getState() {
    const received = this.scanReceived()
    return {
      runtime: this.runtimeInfo(),
      paths: { ...this.paths, storageDir: this.storageDir },
      localRequests: this.scanLocalRequests(received),
      onlineRequests: this.scanWorkRequests(),
      received,
      inbox: this.inboxEntries(),
      jobs: this.recentJobs(),
    }
  }

  async agentStatus({ requestId } = {}) {
    const state = this.getState()
    let received = state.received
    let localRequests = state.localRequests
    let onlineRequests = state.onlineRequests
    if (typeof requestId === 'string' && requestId.trim() !== '') {
      const id = normalizeId(requestId.trim(), 'requestId')
      received = received.filter((item) => item.requestId === id || item.resultId === id)
      localRequests = localRequests.filter((item) => item.id === id)
      onlineRequests = onlineRequests.filter((item) => item.id === id)
    }
    return {
      paths: state.paths,
      runtime: {
        dshVersion: state.runtime.dshVersion,
        os: state.runtime.os,
        arch: state.runtime.arch,
        version: state.runtime.version,
      },
      localRequests: localRequests.slice(0, 12),
      received: received.slice(0, requestId ? 20 : 6),
      totalReceived: state.received.length,
      onlineRequests: onlineRequests.slice(0, 12),
      inbox: state.inbox,
      jobs: state.jobs.slice(0, 8),
    }
  }

  downloadInfo(type, id) {
    const normalizedId = normalizeId(id, '编号')
    if (type === 'request') {
      const fileName = requestZipFileName(normalizedId)
      const filePath = path.join(this.paths.outboxDir, fileName)
      if (!fs.existsSync(filePath)) throw new TransferError(`请求包不存在：${fileName}`, { code: 'not-found' })
      return { path: filePath, fileName, contentType: 'application/zip' }
    }
    if (type === 'result') {
      const fileName = resultZipFileName(normalizedId)
      const filePath = path.join(this.paths.outboxDir, fileName)
      if (!fs.existsSync(filePath)) throw new TransferError(`结果包不存在：${fileName}`, { code: 'not-found' })
      return { path: filePath, fileName, contentType: 'application/zip' }
    }
    throw new TransferError(`未知的下载类型：${String(type)}`, { code: 'invalid-input' })
  }
}
