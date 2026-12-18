import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'

export class TransferError extends Error {
  constructor(message, { code = 'offline-transfer-error', cause } = {}) {
    super(String(message), cause === undefined ? undefined : { cause })
    this.name = 'TransferError'
    this.code = code
  }
}

export const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{2,96}$/
export const SHA256_PATTERN = /^[a-f0-9]{64}$/

export function nowIso() {
  return new Date().toISOString()
}

export function expandHome(value) {
  const text = String(value ?? '')
  if (text === '~') return os.homedir()
  if (text.startsWith('~/') || text.startsWith('~\\')) return path.join(os.homedir(), text.slice(2))
  return text
}

export function ensureDir(directory) {
  fs.mkdirSync(directory, { recursive: true })
  return directory
}

export async function pathExists(target) {
  try {
    await fs.promises.access(target)
    return true
  } catch {
    return false
  }
}

export function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

export function parseJsonText(text, label = 'JSON') {
  try {
    return JSON.parse(stripBom(String(text)))
  } catch (error) {
    throw new TransferError(`${label} 不是有效的 JSON：${error.message}`, { code: 'invalid-json' })
  }
}

export function readJsonFile(file, label = file) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (error) {
    throw new TransferError(`无法读取 ${label}：${error.message}`, { code: 'read-failed', cause: error })
  }
  return parseJsonText(text, label)
}

export function writeFileAtomic(file, data) {
  ensureDir(path.dirname(file))
  const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  try {
    fs.writeFileSync(temp, data)
    fs.renameSync(temp, file)
  } catch (error) {
    try {
      fs.rmSync(temp, { force: true })
    } catch {
      // Best-effort cleanup only.
    }
    throw error
  }
}

export function writeJsonFile(file, value) {
  writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`)
}

export function writeTextFile(file, text) {
  writeFileAtomic(file, text)
}

export function normalizeId(value, label = 'id') {
  const id = typeof value === 'string' ? value.trim() : ''
  if (!ID_PATTERN.test(id)) {
    throw new TransferError(`${label} 无效：${JSON.stringify(String(value ?? '').slice(0, 120))}`, { code: 'invalid-id' })
  }
  return id
}

export function cleanText(value, maxLength, label = 'text') {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw new TransferError(`${label} 必须是字符串`, { code: 'invalid-input' })
  const text = value.replace(/\r\n?/g, '\n').trim()
  if (text.length > maxLength) {
    throw new TransferError(`${label} 过长（最多 ${maxLength} 个字符）`, { code: 'invalid-input' })
  }
  return text
}

export function sanitizeFilename(input, fallback = 'resource.bin') {
  let name = String(input ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
  name = name.replace(/^[. ]+|[. ]+$/g, '')
  if (name === '' || name === '.' || name === '..') name = fallback
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) name = `_${name}`
  if (name.length > 150) {
    const dot = name.lastIndexOf('.')
    const extension = dot > 0 && name.length - dot <= 24 ? name.slice(dot) : ''
    name = `${name.slice(0, 150 - extension.length).replace(/[. ]+$/g, '')}${extension}`
  }
  name = name.replace(/[. ]+$/g, '')
  return name === '' ? fallback : name
}

export function filenameFromUrl(rawUrl, fallback = 'resource.bin') {
  try {
    const parsed = new URL(rawUrl)
    const segments = parsed.pathname.split('/').filter(Boolean)
    const last = segments.length > 0 ? segments[segments.length - 1] : ''
    let decoded = last
    try {
      decoded = decodeURIComponent(last)
    } catch {
      decoded = last
    }
    return sanitizeFilename(decoded, fallback)
  } catch {
    return sanitizeFilename(fallback, 'resource.bin')
  }
}

export function normalizeHttpsUrl(value, label = 'url') {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '' || text.length > 4096) {
    throw new TransferError(`${label} 无效或过长`, { code: 'invalid-url' })
  }
  let parsed
  try {
    parsed = new URL(text)
  } catch {
    throw new TransferError(`${label} 不是有效的 URL：${text.slice(0, 160)}`, { code: 'invalid-url' })
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new TransferError(`${label} 只支持 http/https：${parsed.protocol}`, { code: 'invalid-url' })
  }
  parsed.hash = ''
  return parsed.toString()
}

export function normalizeSha256(value, label = 'sha256') {
  if (value === undefined || value === null || value === '') return null
  const text = String(value).trim().toLowerCase()
  if (!SHA256_PATTERN.test(text)) {
    throw new TransferError(`${label} 必须是 64 位十六进制 SHA-256`, { code: 'invalid-checksum' })
  }
  return text
}

export function isWithin(parent, child) {
  const relative = path.relative(parent, child)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

export function toPosix(relativePath) {
  return relativePath.split(path.sep).join('/')
}

export function formatBytes(bytes) {
  const value = Number(bytes)
  if (!Number.isFinite(value) || value < 0) return '?'
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KiB`
  if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MiB`
  return `${(value / 1024 / 1024 / 1024).toFixed(2)} GiB`
}

export function normalizeRequirement(value) {
  if (typeof value !== 'string') throw new TransferError('requirement 必须是字符串', { code: 'invalid-requirement' })
  const text = value.trim()
  if (text === '' || text.length > 300) {
    throw new TransferError('requirement 不能为空且不能超过 300 个字符', { code: 'invalid-requirement' })
  }
  if (/[\u0000-\u001f\u007f\u2028\u2029]/.test(text)) {
    throw new TransferError('requirement 不能包含控制字符', { code: 'invalid-requirement' })
  }
  if (text.startsWith('-')) {
    throw new TransferError('requirement 不能以 - 开头', { code: 'invalid-requirement' })
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*/.test(text)) {
    throw new TransferError(`requirement 格式无效：${text.slice(0, 100)}`, { code: 'invalid-requirement' })
  }
  if (/(^|\s)--/.test(text)) {
    throw new TransferError('requirement 不能包含 pip 选项', { code: 'invalid-requirement' })
  }
  return text
}

export function requirementName(requirement) {
  const match = /^([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(String(requirement))
  return match ? match[1] : 'python-package'
}

export const TARGET_PATTERNS = {
  python: /^\d+\.\d+(?:\.\d+)?$/,
  platform: /^[A-Za-z0-9_.-]{2,80}$/,
  implementation: /^[A-Za-z][A-Za-z0-9_]*$/,
  abi: /^[A-Za-z0-9_]{2,40}$/,
}

export function normalizeTargetField(field, value) {
  if (value === undefined || value === null || value === '') return null
  const text = typeof value === 'string' ? value.trim() : String(value)
  if (!TARGET_PATTERNS[field].test(text)) {
    throw new TransferError(`target.${field} 无效：${JSON.stringify(text.slice(0, 80))}`, { code: 'invalid-target' })
  }
  return text
}

export function normalizeTargetShape(raw, label = 'target') {
  if (raw === undefined || raw === null) return { python: null, platform: null, implementation: null, abi: null }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TransferError(`${label} 必须是对象`, { code: 'invalid-target' })
  }
  return {
    python: normalizeTargetField('python', raw.python),
    platform: normalizeTargetField('platform', raw.platform),
    implementation: normalizeTargetField('implementation', raw.implementation),
    abi: normalizeTargetField('abi', raw.abi),
  }
}

export function defaultAbi(pythonVersion) {
  return `cp${String(pythonVersion).split('.').slice(0, 2).join('')}`
}

export function defaultPipPlatform(platform = process.platform, arch = process.arch) {
  if (platform === 'win32') {
    return { x64: 'win_amd64', ia32: 'win32', arm64: 'win_arm64' }[arch] ?? null
  }
  if (platform === 'linux') {
    return {
      x64: 'manylinux2014_x86_64',
      arm64: 'manylinux2014_aarch64',
      ia32: 'manylinux2014_i686',
      arm: 'manylinux2014_armv7l',
      ppc64: 'manylinux2014_ppc64le',
      s390x: 'manylinux2014_s390x',
      riscv64: 'manylinux_2_27_riscv64',
    }[arch] ?? null
  }
  if (platform === 'darwin') {
    return { x64: 'macosx_10_9_x86_64', arm64: 'macosx_11_0_arm64' }[arch] ?? null
  }
  return null
}

export function pythonCandidates(configured) {
  const candidates = []
  const add = (command, prefix = []) => {
    if (typeof command !== 'string' || command.trim() === '') return
    const key = `${command}\u0000${prefix.join('\u0000')}`
    if (candidates.some((item) => item.key === key)) return
    candidates.push({ key, command: command.trim(), prefix: [...prefix] })
  }
  if (typeof configured === 'string' && configured.trim() !== '') add(configured)
  if (process.platform === 'win32') {
    add('py', ['-3'])
    add('python')
    add('python3')
  } else {
    add('python3')
    add('python')
  }
  return candidates
}

/**
 * Run a process without a shell and return its combined output. Used for
 * short Python/pip invocations only; arguments are passed as an argv array.
 */
export function runProcess(command, args, options = {}) {
  const {
    cwd,
    env = process.env,
    timeoutMs = 30_000,
    maxOutputBytes = 2 * 1024 * 1024,
    signal,
  } = options
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new TransferError('操作已取消', { code: 'aborted' }))
      return
    }
    let child
    try {
      child = spawn(command, args, {
        cwd,
        env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      reject(error)
      return
    }
    let output = ''
    let bytes = 0
    let timedOut = false
    let settled = false
    const append = (chunk) => {
      const text = chunk.toString('utf8')
      bytes += chunk.length
      output += text
      if (output.length > maxOutputBytes) output = output.slice(-maxOutputBytes)
    }
    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill()
      } catch {
        // The process may already have exited.
      }
    }, timeoutMs)
    const forwardAbort = () => {
      try {
        child.kill()
      } catch {
        // The process may already have exited.
      }
    }
    signal?.addEventListener('abort', forwardAbort, { once: true })
    child.stdout?.on('data', append)
    child.stderr?.on('data', append)
    child.once('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', forwardAbort)
      reject(error)
    })
    child.once('close', (code, exitSignal) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', forwardAbort)
      if (signal?.aborted) {
        reject(new TransferError('操作已取消', { code: 'aborted' }))
        return
      }
      resolve({
        code,
        signal: exitSignal,
        output: output.trim(),
        timedOut,
        truncated: bytes > maxOutputBytes,
      })
    })
  })
}

export async function detectPythonVersion(candidates) {
  const probe = 'import sys; print("%d.%d" % (sys.version_info[0], sys.version_info[1]))'
  for (const candidate of candidates) {
    try {
      const result = await runProcess(candidate.command, [...candidate.prefix, '-c', probe], {
        timeoutMs: 8000,
        maxOutputBytes: 4096,
      })
      const version = result.output.trim().split(/\s+/).pop() ?? ''
      if (result.code === 0 && TARGET_PATTERNS.python.test(version)) {
        return { candidate, version }
      }
    } catch {
      // Try the next candidate.
    }
  }
  return null
}

export async function detectPip(candidates) {
  for (const candidate of candidates) {
    try {
      const result = await runProcess(candidate.command, [...candidate.prefix, '-m', 'pip', '--version'], {
        timeoutMs: 10_000,
        maxOutputBytes: 4096,
      })
      if (result.code === 0) return { candidate, version: result.output.split('\n')[0] ?? '' }
    } catch {
      // Try the next candidate.
    }
  }
  return null
}

export function createId(prefix) {
  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)
  return `${prefix}-${stamp}-${crypto.randomBytes(3).toString('hex')}`
}

export function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

export async function sha256File(file) {
  const hash = crypto.createHash('sha256')
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(file)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.once('error', reject)
    stream.once('end', resolve)
  })
  return hash.digest('hex')
}

export function tailLines(text, maxLines = 12, maxChars = 1600) {
  const lines = String(text ?? '').trim().split(/\r?\n/).slice(-maxLines)
  const joined = lines.join('\n')
  return joined.length > maxChars ? joined.slice(-maxChars) : joined
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
