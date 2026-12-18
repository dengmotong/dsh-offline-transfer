import fs from 'node:fs'
import path from 'node:path'
import {
  TransferError,
  cleanText,
  filenameFromUrl,
  isWithin,
  normalizeHttpsUrl,
  normalizeId,
  normalizeRequirement,
  normalizeSha256,
  normalizeTargetShape,
  nowIso,
  requirementName,
  sanitizeFilename,
  sha256Buffer,
  sha256File,
} from './util.js'

export const REQUEST_SCHEMA = 'dsh-offline-transfer/request/v1'
export const RESULT_SCHEMA = 'dsh-offline-transfer/result/v1'
export const PLUGIN_NAME = 'dsh-offline-transfer'
export const TOOL_VERSION = '0.1.0'
export const REQUEST_ZIP_PREFIX = 'offline-request-'
export const RESULT_ZIP_PREFIX = 'offline-result-'

const MAX_REQUEST_ITEMS = 100
const MAX_REQUIREMENTS = 50
const MAX_RESULT_ITEMS = 200
const MAX_RESULT_FILE_BYTES = 4 * 1024 * 1024 * 1024 - 1

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function requireObject(value, label) {
  if (!isPlainObject(value)) throw new TransferError(`${label} 必须是 JSON 对象`, { code: 'invalid-manifest' })
  return value
}

function optionalText(value, maxLength, label) {
  return cleanText(value, maxLength, label)
}

export function requestZipFileName(id) {
  return `${REQUEST_ZIP_PREFIX}${normalizeId(id, '请求编号')}.zip`
}

export function resultZipFileName(id) {
  return `${RESULT_ZIP_PREFIX}${normalizeId(id, '请求编号')}.zip`
}

function normalizeGenerator(raw) {
  if (!isPlainObject(raw)) return { name: PLUGIN_NAME, version: TOOL_VERSION }
  return {
    name: optionalText(raw.name, 80, 'generator.name') || PLUGIN_NAME,
    version: optionalText(raw.version, 40, 'generator.version') || TOOL_VERSION,
  }
}

function normalizeOrigin(raw) {
  if (!isPlainObject(raw)) return {}
  const result = {}
  if (typeof raw.dshVersion === 'string' && raw.dshVersion.trim() !== '') result.dshVersion = raw.dshVersion.trim().slice(0, 80)
  if (typeof raw.platform === 'string' && raw.platform.trim() !== '') result.platform = raw.platform.trim().slice(0, 40)
  if (typeof raw.arch === 'string' && raw.arch.trim() !== '') result.arch = raw.arch.trim().slice(0, 40)
  if (typeof raw.sessionId === 'string' && raw.sessionId.trim() !== '') result.sessionId = raw.sessionId.trim().slice(0, 160)
  return result
}

function targetComplete(target) {
  return Boolean(target && target.python && target.platform && target.implementation && target.abi)
}

function validateStoredRequestItem(raw, index, globalTarget, seenIds) {
  const label = `items[${index}]`
  requireObject(raw, label)
  const id = normalizeId(raw.id, `${label}.id`)
  if (seenIds.has(id)) throw new TransferError(`请求条目编号重复：${id}`, { code: 'invalid-manifest' })
  seenIds.add(id)
  const reason = optionalText(raw.reason, 500, `${label}.reason`)
  if (raw.kind === 'python') {
    if (!Array.isArray(raw.requirements) || raw.requirements.length === 0 || raw.requirements.length > MAX_REQUIREMENTS) {
      throw new TransferError(`${label}：Python 条目需要 1–${MAX_REQUIREMENTS} 个 requirements`, { code: 'invalid-manifest' })
    }
    const requirements = raw.requirements.map((requirement, requirementIndex) =>
      normalizeRequirement(requirement, `${label}.requirements[${requirementIndex}]`))
    const target = normalizeTargetShape(raw.target ?? globalTarget, `${label}.target`)
    if (!targetComplete(target)) {
      throw new TransferError(`${label}：Python 条目缺少完整的目标环境（python/platform/implementation/abi）`, { code: 'invalid-manifest' })
    }
    let indexUrl = null
    if (raw.indexUrl !== undefined && raw.indexUrl !== null && raw.indexUrl !== '') {
      indexUrl = normalizeHttpsUrl(raw.indexUrl, `${label}.indexUrl`)
    }
    const item = {
      id,
      kind: 'python',
      name: optionalText(raw.name, 160, `${label}.name`) || requirementName(requirements[0]),
      requirements,
      target,
      reason,
    }
    if (indexUrl) item.indexUrl = indexUrl
    return item
  }
  if (raw.kind === 'url') {
    const url = normalizeHttpsUrl(raw.url, `${label}.url`)
    const filename = sanitizeFilename(
      optionalText(raw.filename, 200, `${label}.filename`) || filenameFromUrl(url),
      'resource.bin',
    )
    return {
      id,
      kind: 'url',
      name: optionalText(raw.name, 160, `${label}.name`) || filename,
      url,
      filename,
      sha256: normalizeSha256(raw.sha256, `${label}.sha256`),
      reason,
    }
  }
  throw new TransferError(`${label}：不支持的条目类型 ${JSON.stringify(raw.kind)}`, { code: 'invalid-manifest' })
}

/** Validate a request manifest and return the canonical object used everywhere. */
export function validateRequestManifest(manifest) {
  requireObject(manifest, '请求清单')
  if (manifest.schema !== REQUEST_SCHEMA) {
    throw new TransferError('不是 dsh-offline-transfer 请求清单（schema 不匹配）', { code: 'invalid-manifest' })
  }
  const id = normalizeId(manifest.id, '请求编号')
  const createdAt = typeof manifest.createdAt === 'string' && manifest.createdAt.trim() !== ''
    ? manifest.createdAt.trim().slice(0, 40)
    : nowIso()
  const title = optionalText(manifest.title, 160, '请求标题') || '离线资源请求'
  const note = optionalText(manifest.note, 4000, '请求说明')
  const globalTarget = normalizeTargetShape(manifest.target, 'target')
  const rawItems = manifest.items
  if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > MAX_REQUEST_ITEMS) {
    throw new TransferError(`请求必须包含 1–${MAX_REQUEST_ITEMS} 个条目`, { code: 'invalid-manifest' })
  }
  const seenIds = new Set()
  const items = rawItems.map((raw, index) => validateStoredRequestItem(raw, index, globalTarget, seenIds))
  return {
    schema: REQUEST_SCHEMA,
    id,
    createdAt,
    title,
    note,
    generator: normalizeGenerator(manifest.generator),
    target: globalTarget,
    items,
    origin: normalizeOrigin(manifest.origin),
  }
}

export function digestRequest(manifest) {
  return sha256Buffer(Buffer.from(JSON.stringify(manifest), 'utf8'))
}

function normalizeProducer(raw) {
  if (!isPlainObject(raw)) return { kind: 'unknown', name: PLUGIN_NAME, version: '', platform: '' }
  const producer = {
    kind: optionalText(raw.kind, 40, 'producer.kind') || 'unknown',
    name: optionalText(raw.name, 80, 'producer.name') || PLUGIN_NAME,
    version: optionalText(raw.version, 40, 'producer.version'),
    platform: optionalText(raw.platform, 40, 'producer.platform'),
  }
  if (typeof raw.arch === 'string' && raw.arch.trim() !== '') producer.arch = raw.arch.trim().slice(0, 40)
  if (typeof raw.dshVersion === 'string' && raw.dshVersion.trim() !== '') producer.dshVersion = raw.dshVersion.trim().slice(0, 80)
  return producer
}

function normalizePayloadPath(value, label) {
  if (typeof value !== 'string' || value === '' || value.length > 500) {
    throw new TransferError(`${label} 路径无效`, { code: 'invalid-manifest' })
  }
  if (value.includes('\\') || value.startsWith('/') || value.endsWith('/')) {
    throw new TransferError(`${label} 路径必须是以 payload/ 开头的相对 POSIX 路径`, { code: 'invalid-manifest' })
  }
  const segments = value.split('/')
  if (segments[0] !== 'payload' || segments.length < 2) {
    throw new TransferError(`${label} 路径必须位于 payload/ 下`, { code: 'invalid-manifest' })
  }
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new TransferError(`${label} 路径不安全：${value}`, { code: 'invalid-manifest' })
    }
    if (/[<>:"|?*\u0000-\u001f\u007f]/.test(segment) || /[. ]$/.test(segment)) {
      throw new TransferError(`${label} 路径包含不支持的字符：${value}`, { code: 'invalid-manifest' })
    }
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment)) {
      throw new TransferError(`${label} 路径包含 Windows 保留名称：${value}`, { code: 'invalid-manifest' })
    }
  }
  return segments.join('/')
}

async function verifyPayloadFile(baseDir, filePath, declaredBytes, declaredSha256, label) {
  const realBase = fs.realpathSync(baseDir)
  const source = path.resolve(baseDir, ...filePath.split('/'))
  if (!isWithin(path.resolve(baseDir), source)) {
    throw new TransferError(`${label} 路径逃出结果包`, { code: 'unsafe-result' })
  }
  let lstat
  try {
    lstat = fs.lstatSync(source)
  } catch {
    throw new TransferError(`${label} 文件缺失：${filePath}`, { code: 'missing-result-file' })
  }
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw new TransferError(`${label} 必须是普通文件：${filePath}`, { code: 'unsafe-result' })
  }
  const realSource = fs.realpathSync(source)
  if (!isWithin(realBase, realSource)) {
    throw new TransferError(`${label} 文件逃出结果包：${filePath}`, { code: 'unsafe-result' })
  }
  if (lstat.size !== declaredBytes) {
    throw new TransferError(`${label} 文件大小不符：${filePath}（清单 ${declaredBytes}，实际 ${lstat.size}）`, {
      code: 'checksum-mismatch',
    })
  }
  const actual = await sha256File(realSource)
  if (actual !== declaredSha256) {
    throw new TransferError(`${label} SHA-256 不符：${filePath}`, { code: 'checksum-mismatch' })
  }
}

async function validateResultItem(raw, index, { globalTarget, baseDir, seenIds, seenPaths }) {
  const label = `items[${index}]`
  requireObject(raw, label)
  const id = normalizeId(raw.id, `${label}.id`)
  if (seenIds.has(id)) throw new TransferError(`结果条目编号重复：${id}`, { code: 'invalid-manifest' })
  seenIds.add(id)
  if (raw.kind !== 'python' && raw.kind !== 'url') {
    throw new TransferError(`${label}：不支持的结果条目类型`, { code: 'invalid-manifest' })
  }
  if (raw.status !== 'downloaded' && raw.status !== 'failed') {
    throw new TransferError(`${label}：不支持的结果状态 ${JSON.stringify(raw.status)}`, { code: 'invalid-manifest' })
  }
  const name = optionalText(raw.name, 160, `${label}.name`) || id
  const error = raw.status === 'failed'
    ? (optionalText(raw.error, 1600, `${label}.error`) || '下载失败（未提供错误信息）')
    : null
  let requirements
  let target
  if (raw.kind === 'python') {
    if (!Array.isArray(raw.requirements) || raw.requirements.length === 0 || raw.requirements.length > MAX_REQUIREMENTS) {
      throw new TransferError(`${label}：Python 结果条目缺少 requirements`, { code: 'invalid-manifest' })
    }
    requirements = raw.requirements.map((requirement, requirementIndex) =>
      normalizeRequirement(requirement, `${label}.requirements[${requirementIndex}]`))
    target = normalizeTargetShape(raw.target ?? globalTarget, `${label}.target`)
    if (!targetComplete(target)) {
      throw new TransferError(`${label}：Python 结果条目缺少完整目标环境`, { code: 'invalid-manifest' })
    }
  }
  const rawFiles = raw.files === undefined ? [] : raw.files
  if (!Array.isArray(rawFiles)) throw new TransferError(`${label}.files 必须是数组`, { code: 'invalid-manifest' })
  if (raw.status === 'downloaded' && rawFiles.length === 0) {
    throw new TransferError(`${label}：已下载条目缺少文件`, { code: 'invalid-manifest' })
  }
  if (raw.status === 'failed' && rawFiles.length > 0) {
    throw new TransferError(`${label}：失败条目不应包含文件`, { code: 'invalid-manifest' })
  }
  const files = []
  for (let fileIndex = 0; fileIndex < rawFiles.length; fileIndex += 1) {
    const rawFile = rawFiles[fileIndex]
    const fileLabel = `${label}.files[${fileIndex}]`
    requireObject(rawFile, fileLabel)
    const relative = normalizePayloadPath(rawFile.path, fileLabel)
    if (seenPaths.has(relative)) throw new TransferError(`结果包内文件路径重复：${relative}`, { code: 'invalid-manifest' })
    seenPaths.add(relative)
    const bytes = Number(rawFile.bytes)
    if (!Number.isInteger(bytes) || bytes < 0 || bytes > MAX_RESULT_FILE_BYTES) {
      throw new TransferError(`${fileLabel}.bytes 无效`, { code: 'invalid-manifest' })
    }
    const sha256 = normalizeSha256(rawFile.sha256, `${fileLabel}.sha256`)
    if (sha256 === null) throw new TransferError(`${fileLabel}.sha256 必须提供`, { code: 'invalid-manifest' })
    await verifyPayloadFile(baseDir, relative, bytes, sha256, fileLabel)
    files.push({
      path: relative,
      filename: sanitizeFilename(optionalText(rawFile.filename, 200, `${fileLabel}.filename`) || relative.split('/').pop()),
      bytes,
      sha256,
    })
  }
  const item = { id, kind: raw.kind, name, status: raw.status, error, files }
  if (raw.kind === 'python') {
    item.requirements = requirements
    item.target = target
    if (raw.status === 'downloaded' && files.length > 0) {
      item.install = {
        type: 'python-offline',
        requirements,
        findLinks: files[0].path.split('/').slice(0, -1).join('/'),
      }
    }
  }
  return item
}

/**
 * Validate a result manifest, verify every referenced payload file (exists,
 * regular file, size and SHA-256), and return its canonical form.
 */
export async function validateResultManifest(manifest, { baseDir }) {
  requireObject(manifest, '结果清单')
  if (manifest.schema !== RESULT_SCHEMA) {
    throw new TransferError('不是 dsh-offline-transfer 结果清单（schema 不匹配）', { code: 'invalid-manifest' })
  }
  const id = normalizeId(manifest.id, '结果编号')
  const requestId = normalizeId(manifest.requestId, '请求编号')
  const requestTitle = optionalText(manifest.requestTitle, 160, '请求标题') || requestId
  const createdAt = typeof manifest.createdAt === 'string' && manifest.createdAt.trim() !== ''
    ? manifest.createdAt.trim().slice(0, 40)
    : nowIso()
  const rawItems = manifest.items
  if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > MAX_RESULT_ITEMS) {
    throw new TransferError(`结果必须包含 1–${MAX_RESULT_ITEMS} 个条目`, { code: 'invalid-manifest' })
  }
  const globalTarget = normalizeTargetShape(manifest.target, 'target')
  const seenIds = new Set()
  const seenPaths = new Set()
  const items = []
  for (let index = 0; index < rawItems.length; index += 1) {
    items.push(await validateResultItem(rawItems[index], index, {
      globalTarget,
      baseDir,
      seenIds,
      seenPaths,
    }))
  }
  const downloaded = items.filter((item) => item.status === 'downloaded').length
  const failed = items.length - downloaded
  const expectedStatus = failed === 0 ? 'complete' : downloaded > 0 ? 'partial' : 'failed'
  if (manifest.status !== expectedStatus) {
    throw new TransferError(`结果状态与条目不一致：清单为 ${JSON.stringify(manifest.status)}，应为 ${expectedStatus}`, {
      code: 'invalid-manifest',
    })
  }
  return {
    schema: RESULT_SCHEMA,
    id,
    requestId,
    requestTitle,
    createdAt,
    status: expectedStatus,
    producer: normalizeProducer(manifest.producer),
    items,
    summary: { total: items.length, downloaded, failed },
    errors: [],
  }
}

export { isPlainObject, normalizeProducer, targetComplete, verifyPayloadFile, normalizePayloadPath }
