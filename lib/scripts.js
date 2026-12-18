import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ASSET_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets')

export const SCRIPT_FILES = ['download.ps1', 'run-download.cmd', 'download.sh', 'download.py']

let cachedAssets = null

export function getScriptAssets() {
  if (cachedAssets === null) {
    cachedAssets = {}
    for (const name of SCRIPT_FILES) {
      cachedAssets[name] = fs.readFileSync(path.join(ASSET_DIR, name))
    }
  }
  return cachedAssets
}

function kindLabel(item) {
  return item.kind === 'python' ? 'Python 包（pip）' : '直接下载（HTTP/HTTPS）'
}

function targetText(target) {
  if (!target || !target.python || !target.platform || !target.implementation || !target.abi) return '未指定（无 Python 包条目）'
  return `Python ${target.python} / ${target.platform} / implementation=${target.implementation} / abi=${target.abi}`
}

function itemLines(item) {
  const lines = [`[${item.id}] ${kindLabel(item)}`]
  lines.push(`  名称: ${item.name}`)
  if (item.kind === 'python') {
    lines.push(`  依赖要求: ${item.requirements.join(' ; ')}`)
    lines.push(`  目标环境: ${targetText(item.target)}`)
    if (item.indexUrl) lines.push(`  PyPI 索引: ${item.indexUrl}`)
    lines.push('  预期文件: pip 会为以上目标环境解析并下载依赖闭包中的 wheel 文件；具体文件名记录在结果 manifest.json 中。')
  } else {
    lines.push(`  下载地址: ${item.url}`)
    lines.push(`  保存文件名: ${item.filename}`)
    lines.push(`  预期 SHA-256: ${item.sha256 ?? '（未提供，下载后计算）'}`)
  }
  if (item.reason) lines.push(`  需求原因: ${item.reason}`)
  return lines
}

export function renderFilesTxt(manifest) {
  const lines = []
  lines.push('DSH 离线资源请求 · 文件与需求列表')
  lines.push('='.repeat(64))
  lines.push(`请求编号: ${manifest.id}`)
  lines.push(`标题: ${manifest.title}`)
  lines.push(`创建时间: ${manifest.createdAt}`)
  lines.push(`生成器: ${manifest.generator.name} ${manifest.generator.version}`)
  lines.push(`目标环境: ${targetText(manifest.target)}`)
  lines.push(`条目数量: ${manifest.items.length}`)
  if (manifest.note) {
    lines.push('')
    lines.push('补充说明:')
    lines.push(manifest.note)
  }
  lines.push('')
  lines.push('请求条目')
  lines.push('-'.repeat(64))
  manifest.items.forEach((item, index) => {
    if (index > 0) lines.push('')
    lines.push(...itemLines(item))
  })
  lines.push('')
  lines.push('程序文件')
  lines.push('-'.repeat(64))
  lines.push('manifest.json      机器可读的请求清单（不要手工修改）')
  lines.push('README.md          本说明文档')
  lines.push('files.txt          本文件列表')
  lines.push('download.ps1       Windows PowerShell 独立下载脚本')
  lines.push('run-download.cmd   双击运行 download.ps1 的 Windows 包装脚本')
  lines.push('download.sh        在线 Linux/macOS 上运行 download.py 的脚本')
  lines.push('download.py        使用 Python 标准库的独立下载脚本')
  lines.push('')
  return `${lines.join('\n')}\n`
}

export function renderRequestReadme(manifest, { requestZipName }) {
  const lines = []
  lines.push(`# 离线资源请求：${manifest.title}`)
  lines.push('')
  lines.push(`- 请求编号：\`${manifest.id}\``)
  lines.push(`- 创建时间：${manifest.createdAt}`)
  lines.push(`- 请求条目：${manifest.items.length} 项`)
  lines.push(`- 目标运行环境：${targetText(manifest.target)}`)
  lines.push(`- 由 ${manifest.generator.name} ${manifest.generator.version} 生成`)
  lines.push('')
  lines.push('这个压缩包包含一个完整的离线资源需求：需要下载的 Python 包或直接 URL、机器可读清单 `manifest.json`、独立下载脚本和使用说明。它由离线电脑上的 DSH 插件生成，需要带到联网电脑上处理。')
  lines.push('')
  if (manifest.note) {
    lines.push('## 需求说明')
    lines.push('')
    lines.push(manifest.note)
    lines.push('')
  }
  lines.push('## 需要获取的资源')
  lines.push('')
  for (const item of manifest.items) {
    lines.push(`- **${item.id} · ${item.name}**（${kindLabel(item)}）`)
    if (item.kind === 'python') {
      lines.push(`  - 依赖要求：\`${item.requirements.join('` `')}\``)
      lines.push(`  - 目标环境：${targetText(item.target)}`)
    } else {
      lines.push(`  - URL：${item.url}`)
      lines.push(`  - 文件名：\`${item.filename}\``)
      lines.push(`  - SHA-256：${item.sha256 ? `\`${item.sha256}\`` : '未提供（下载后计算）'}`)
    }
    if (item.reason) lines.push(`  - 原因：${item.reason}`)
  }
  lines.push('')
  lines.push('完整的条目和已知校验和见 [files.txt](files.txt) 与 [manifest.json](manifest.json)。')
  lines.push('')
  lines.push('## 在联网电脑上处理')
  lines.push('')
  lines.push(`把本压缩包（\`${requestZipName}\`）复制到联网电脑并解压。任选下面一种方式：`)
  lines.push('')
  lines.push('### 方式 A：联网电脑上也有 DSH（推荐）')
  lines.push('')
  lines.push('1. 在联网 DSH 中打开侧栏 **离线资源** → **联网设备**。')
  lines.push('2. 把请求压缩包放入“收件箱”目录，或在“导入路径”中填写这个压缩包/解压后文件夹的路径，然后点击导入。')
  lines.push('3. 在已导入的请求上点击 **下载并导出**。插件会下载所有资源并生成结果压缩包。')
  lines.push('4. 点击结果旁的 **下载结果包**，或从输出目录取出 `offline-result-*.zip`，把它带回离线电脑。')
  lines.push('')
  lines.push('### 方式 B：只有联网 Windows 电脑，没有 DSH')
  lines.push('')
  lines.push('1. 解压请求压缩包。')
  lines.push('2. 双击 `run-download.cmd`，或在 PowerShell 中运行：')
  lines.push('')
  lines.push('   ```powershell')
  lines.push('   powershell -NoProfile -ExecutionPolicy Bypass -File .\\download.ps1')
  lines.push('   ```')
  lines.push('')
  lines.push('   脚本会在当前文件夹生成 `downloaded/`，内含 `manifest.json` 和 `payload/`。如果之前运行过，可加 `-Force` 重新生成。')
  lines.push('3. 把整个 `downloaded` 文件夹带回离线电脑。')
  lines.push('')
  lines.push('### 方式 C：联网 Linux/macOS 电脑，没有 DSH')
  lines.push('')
  lines.push('1. 解压请求压缩包，运行 `sh download.sh`（需要 Python 3；Python 包还需要可用的 `python3 -m pip`）。')
  lines.push('2. 脚本同样在当前目录生成 `downloaded/`，把它带回离线电脑。')
  lines.push('')
  lines.push('## 回到离线电脑')
  lines.push('')
  lines.push('1. 在离线 DSH 中打开侧栏 **离线资源** → **离线设备**。')
  lines.push('2. 把结果包（`offline-result-*.zip`，或脚本生成的 `downloaded` 文件夹）放入收件箱目录，或直接在“导入路径”中填写它的路径，然后点击导入。')
  lines.push('3. 导入后回到原来的会话，让 DSH 继续任务。DSH 可以用 `offline_transfer` 工具（`action: "status"`）看到已导入文件的本地绝对路径和 Python 离线安装命令。')
  lines.push('')
  lines.push('`downloaded` 也可以嵌套在本请求文件夹内：把脚本产物 `downloaded` 留在解压目录里一起带回，插件会优先识别该结果。')
  lines.push('')
  lines.push('## 注意事项')
  lines.push('')
  lines.push('- 不要手工修改 `manifest.json`：校验和不匹配或文件缺失的条目会被拒绝导入。')
  lines.push('- Python 包默认只下载适用于目标环境的预编译 wheel（`--only-binary=:all:`），不会在离线电脑上编译源码包。')
  lines.push('- 下载脚本不会执行下载到的文件，也不会安装 Python 包；它只负责下载、校验和打包。')
  lines.push('- 在线 DSH 插件与独立下载脚本都不需要向任何 DSH 服务器上传请求内容；它们只访问资源清单中的 URL 和 PyPI 索引。')
  lines.push('')
  lines.push(`请求压缩包的文件名应为 \`${requestZipName}\`。`)
  lines.push('')
  return `${lines.join('\n')}\n`
}

export function renderResultReadme(result) {
  const lines = []
  lines.push(`# 离线资源结果：${result.requestTitle || result.requestId}`)
  lines.push('')
  lines.push(`- 结果编号：\`${result.id}\``)
  lines.push(`- 请求编号：\`${result.requestId}\``)
  lines.push(`- 生成时间：${result.createdAt}`)
  lines.push(`- 总体状态：${result.status}（成功 ${result.summary.downloaded} / 共 ${result.summary.total}）`)
  lines.push('- 生成方式：联网 DSH 的 dsh-offline-transfer 插件')
  lines.push('')
  lines.push('## 如何处理')
  lines.push('')
  lines.push('把本结果包（压缩包或解压后的文件夹）复制到离线电脑。在离线 DSH 的侧栏 **离线资源** → **离线设备** 中导入它（放入收件箱或填写本地路径）。导入后回到会话，让 DSH 继续任务。')
  lines.push('')
  lines.push('## 条目结果')
  lines.push('')
  for (const item of result.items) {
    lines.push(`### ${item.id} · ${item.name}`)
    lines.push('')
    lines.push(`- 类型：${kindLabel(item)}`)
    lines.push(`- 状态：${item.status === 'downloaded' ? '已下载' : '失败'}`)
    if (item.status === 'downloaded') {
      for (const file of item.files) {
        lines.push(`- 文件：\`${file.path}\`（${file.bytes} 字节，SHA-256 \`${file.sha256}\`）`)
      }
    } else if (item.error) {
      lines.push(`- 错误：${item.error.replace(/\s+/g, ' ').slice(0, 500)}`)
    }
    lines.push('')
  }
  lines.push('校验和记录在 `manifest.json` 中；导入时插件会逐一验证。失败条目可以在联网电脑上重新处理请求。')
  lines.push('')
  return `${lines.join('\n')}\n`
}

export function renderResultFilesTxt(result) {
  const lines = []
  lines.push('DSH 离线资源结果 · 文件列表')
  lines.push('='.repeat(64))
  lines.push(`结果编号: ${result.id}`)
  lines.push(`请求编号: ${result.requestId}`)
  lines.push(`标题: ${result.requestTitle || result.requestId}`)
  lines.push(`创建时间: ${result.createdAt}`)
  lines.push(`状态: ${result.status}`)
  lines.push('')
  for (const item of result.items) {
    lines.push(`[${item.id}] ${item.name} · ${item.status}`)
    if (item.files.length === 0) {
      lines.push(`  无文件${item.error ? `：${String(item.error).replace(/\s+/g, ' ').slice(0, 300)}` : ''}`)
    }
    for (const file of item.files) {
      lines.push(`  - ${file.path}  ${file.bytes} bytes  sha256=${file.sha256}`)
    }
    lines.push('')
  }
  return `${lines.join('\n')}\n`
}
