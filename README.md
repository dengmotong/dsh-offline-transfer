# dsh-offline-transfer · 离线资源接力

让离线的 Windows DSH 设备也能获得联网资源：会话里下载 Python 包、exe 或库失败后，把需求交给插件；插件生成请求包、下载脚本、说明和文件列表。用户把包带到联网电脑，用联网 DSH 或独立脚本下载，再把结果带回离线设备导入，继续原来的任务。

同一套插件同时支持两种角色：

- **离线设备**：会话中登记资源需求；导入并校验带回来的结果。
- **联网设备**：导入离线请求，下载目标平台的资源并导出结果包。

## 安装

在 DSH 的「插件」页选择「添加插件」，填写本目录的绝对路径；或在有权限的会话中使用插件管理工具安装本目录。安装后侧栏出现 **离线资源**。

当前源码目录：`/root/codepath/dsh插件开发/dsh-offline-transfer`。

## 典型流程

### 1. 在离线设备上登记需求

会话中的下载命令（例如 `pip install requests` 或 `Invoke-WebRequest`）因断网失败后，DSH 会看到一个网络失败提醒，并可调用 `offline_transfer`：

```json
{
  "action": "request",
  "title": "为数据处理任务准备依赖",
  "note": "需要 six 与一个 ffmpeg 压缩包",
  "items": [
    { "kind": "python", "requirements": ["six==1.16.0"], "reason": "Python 依赖" },
    { "kind": "url", "url": "https://example.com/tools/ffmpeg.zip", "filename": "ffmpeg.zip", "reason": "转码工具" }
  ],
  "targetPython": "3.12",
  "targetPlatform": "win_amd64"
}
```

插件会生成一个请求包。离线设备上可以在侧栏 **离线资源 → 离线设备** 看到它并点击 **下载请求包**；请求包也保存在插件目录的 `outbox/` 中。

> 自动提醒只负责提示模型；真正提交哪些资源仍由模型或用户决定。插件不会自动发起下载请求。

### 2. 在联网电脑上下载

**方式 A：联网电脑上也有 DSH（推荐）**

1. 把 `offline-request-<请求编号>.zip` 复制到联网电脑。
2. 在联网 DSH 中打开 **离线资源 → 联网设备**。
3. 把 ZIP 放进联网 DSH 的 `inbox/` 后点击 **导入全部**，或在「导入请求包」中填写 ZIP/解压文件夹的绝对路径并点击 **导入请求**。
4. 在已导入的请求上点击 **下载并导出**。Python 包通过本机 `python -m pip download` 解析并下载目标环境 wheel（包括依赖）；URL 逐一下载并校验可选的 SHA-256。
5. 完成后点击 **下载结果包**，或从联网 DSH 的 `outbox/offline-result-<请求编号>.zip` 取得结果。

**方式 B：联网 Windows 电脑没有 DSH**

1. 解压请求 ZIP。
2. 双击 `run-download.cmd`，或在 PowerShell 中运行：

   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File .\download.ps1
   ```

   脚本只需要 Windows PowerShell 5.1+；Python 条目需要本机有 `py -3` 或 `python` 及 pip。脚本会在当前目录生成 `downloaded/`（`manifest.json` + `payload/`）。已有 `downloaded/` 时默认拒绝覆盖，可加 `-Force`。

**方式 C：联网 Linux/macOS 电脑没有 DSH**

```sh
sh download.sh
```

需要 Python 3；Python 包需要可用的 `python3 -m pip`。同样在当前目录生成 `downloaded/`。

### 3. 回到离线设备导入

1. 把结果 ZIP，或脚本生成的整个 `downloaded/` 文件夹，复制回离线电脑。
2. 在离线 DSH 中打开 **离线资源 → 离线设备**。
3. 把它放进离线 DSH 的 `inbox/` 后点击 **导入全部**，或在「导入结果」中填写 ZIP/文件夹的绝对路径并点击 **导入结果**。
4. 插件会验证结果清单、每个文件的大小和 SHA-256，把它们保存到 `downloads/<请求编号>/<结果编号>/`。
5. 回到原会话，让 DSH 继续任务。DSH 调用：

   ```json
   { "action": "status" }
   ```

   即可得到每个文件在本机的绝对路径。Python 条目还会附带可以直接执行的离线安装命令，例如：

   ```powershell
   python -m pip install --no-index --find-links "C:\Users\me\dsh-offline-transfer\downloads\req-...\res-...\payload\item-1\python" six==1.16.0
   ```

## 请求包内容

`outbox/offline-request-<请求编号>.zip` 解压后包含：

| 文件 | 作用 |
| --- | --- |
| `manifest.json` | 机器可读请求清单，包含条目、URL、requirements、目标和可选校验和。**不要手工修改**。 |
| `README.md` | 中文操作说明。 |
| `files.txt` | 人类可读的条目与文件列表。 |
| `download.ps1` | Windows 独立下载脚本（PowerShell）。 |
| `run-download.cmd` | 双击运行 `download.ps1` 的包装脚本。 |
| `download.sh` | Linux/macOS 包装脚本，调用 `download.py`。 |
| `download.py` | 使用 Python 标准库的独立下载脚本。 |

结果包包含 `manifest.json` 和 `payload/`。联网 DSH 生成的结果包还带 `README.md` 和 `files.txt`。

### 支持的条目

- `kind: "python"`：
  - 用 `requirements: ["numpy==2.1.0", "requests>=2.31"]` 描述，或
  - 用 `name` + `version`（生成 `name==version`）或 `name` + `spec`（如 `>=2.31,<3`）描述。
  - 通过 pip 下载目标环境的预编译 wheel 及其依赖闭包。目标环境字段：`targetPython`、`targetPlatform`（如 `win_amd64`）、`targetImplementation`（默认 `cp`）、`targetAbi`（默认由 Python 版本生成，如 `cp312`）。
  - 未传目标时，插件会尝试检测本机 Python 并从当前系统推断平台；无法确定时会要求显式提供。
  - 只下载 wheel（`--only-binary=:all:`），不会为离线电脑构建源码包。
- `kind: "url"`（`file`、`exe`、`library` 等别名等价）：
  - `url` 必须是 `http:` 或 `https:`。
  - `filename` 可省略，会从 URL 路径推导；建议为没有扩展名或带查询参数的下载地址显式指定。
  - `sha256` 可选；提供时会强制校验，不匹配就判定该条目失败。**不要编造未知的 SHA-256。**

## 侧栏页面

侧栏 **离线资源** 页面顶部显示插件目录、收件箱和输出目录。

- **离线设备** 标签页：本机请求包列表、已导入资源（本地路径、离线安装命令）、导入结果、收件箱。
- **联网设备** 标签页：导入请求、处理进度、失败原因、结果下载、收件箱。

页面与工具调用同一套 Host 服务；从页面导入、下载或处理，与通过 `offline_transfer` 工具得到的结果一致。

## 收件箱

默认目录：

```text
~/dsh-offline-transfer/
├── inbox/       # 放请求包或结果包；页面可逐个或全部导入
├── outbox/      # 生成的请求包和结果包
├── requests/    # 本机生成的请求包源目录
├── work/        # 联网侧导入的请求及处理结果
├── downloads/   # 离线侧接收的结果（按请求/结果编号分目录）
└── tmp/         # 解压与处理中的临时文件
```

页面上的路径输入框可以填写任意本机 ZIP 或文件夹的绝对路径，不限于收件箱。导入也支持：

- 离线 DSH 导出的请求/结果 ZIP；
- 解压后的顶层文件夹；
- 独立脚本生成的 `downloaded/` 文件夹；
- 同时包含请求清单和 `downloaded/` 结果文件夹的请求目录（自动优先识别脚本结果）。

## Agent 工具 `offline_transfer`

| action | 作用 |
| --- | --- |
| `request` | 在离线设备创建请求包；需要 `items`，可选 `title`、`note` 和 Python 目标字段。 |
| `import` | 导入 `path` 指定的请求包或结果包；省略 `path` 时导入收件箱中所有有效条目。 |
| `process` | 在联网设备下载已导入请求（`requestId`）；默认完整结果已存在时直接复用，`force: true` 可强制重新下载。 |
| `status` | 列出本机请求包、已导入资源、文件绝对路径、离线 pip 命令、联网请求、收件箱和任务；可用 `requestId` 缩小范围。 |

DSH 在工具结果里发现 DNS 失败、连接被拒绝、超时、网络不可达等特征时，会给模型附加一条有冷却时间的提醒。提醒只是建议模型在确实需要联网资源时调用 `offline_transfer`，不会自动提交请求。

## 配置

在 profile 的 `cordis.patch.yml` 中覆盖 `offline-transfer` 行的 `config`：

```yaml
- id: offline-transfer
  name: dsh-offline-transfer
  config:
    storageDir: D:/dsh-offline-transfer
    downloadTimeoutMs: 1800000
    pipTimeoutMs: 1800000
    maxFileBytes: 2147483648
    maxImportBytes: 8589934592
    # python: C:/Python312/python.exe
    # pipIndexUrl: https://pypi.org/simple
```

| 配置 | 默认 | 说明 |
| --- | --- | --- |
| `storageDir` | `~/dsh-offline-transfer` | 数据目录，支持 `~`。 |
| `downloadTimeoutMs` | `1800000` | 单个 URL 下载/请求超时。 |
| `pipTimeoutMs` | `1800000` | 单个 Python 条目的 pip 下载超时。 |
| `maxFileBytes` | 2 GiB | 单个文件大小上限（下载、导入）。 |
| `maxImportBytes` | 8 GiB | ZIP 解压后总大小上限。 |
| `python` | 自动检测 | 指定用于 `pip download` 和 Python 版本检测的解释器路径。 |
| `pipIndexUrl` | pip 默认 | 可选的 PyPI 索引 URL；请求条目自己的 `indexUrl` 优先。 |

离线设备生成 Python 请求时如果需要指定目标环境，可使用工具参数 `targetPython`、`targetPlatform`、`targetImplementation`、`targetAbi`，或在会话中告知 DSH 目标 Python 版本与平台。

## 安全与边界

- 下载源只允许 `http` / `https`；请求中的 URL、requirements 和文件名都会校验。requirements 禁止以 `-` 开头和包含 pip 选项。
- 导入 ZIP 时拒绝路径穿越、绝对路径、符号链接、加密条目、重复条目、Windows 保留名和超限体积；不支持 ZIP64。
- 结果导入会验证清单、文件大小和 SHA-256；校验失败不会写入 `downloads/`。
- 导入结果以「请求编号 / 结果编号」隔离目录；同一结果重复导入是无操作，请求编号相同但内容不同会被拒绝。
- 下载的结果不会自动执行，Python 包不会自动安装。是否执行安装命令由用户或模型在会话中决定。
- 结果包没有端到端加密或签名；插件只保证包内文件与清单一致，不验证包由谁生成。请通过可信介质传输，并在导入前确认来源。
- Python 包只支持预编译 wheel；只提供 sdist 的包会失败，此时可以改用 `kind: "url"` 指定源码包 URL 并手工处理。
- 经典 ZIP 限制：单个文件或压缩包接近/超过 4 GB 会失败；可改为直接传输结果文件夹（目前联网 DSH 导出和独立脚本都使用经典 ZIP，因此超大结果更适合在联网侧直接复制文件夹后离线导入）。
- 任务进度保存在 Host 内存中，DSH 重启后当前任务的进度条会消失；已经写入磁盘的请求包、结果包和已导入结果不会丢失。
- 联网电脑需要能访问对应的 PyPI 索引和 URL；下载时不会运行目标包。

## 开发与测试

```bash
cd /root/codepath/dsh插件开发/dsh-offline-transfer
for f in index.js client.js lib/*.js; do node --check "$f" || exit 1; done
node --test test/*.test.mjs
```

插件无第三方运行时依赖。测试覆盖：完整 URL 往返、独立 Python 脚本、重复/冲突导入、校验和篡改拒绝、ZIP 路径穿越拒绝、收件箱流程、客户端模块与词典、网络失败提醒逻辑、工具动作分发。

在 Linux 上已用 PowerShell 7.4.6 验证过 `download.ps1` 的 URL 和 pip 条目；尚未在本仓库的自动化测试中覆盖 Windows PowerShell 5.1 真机。

## 限制与后续

- 当前尚未在真实 Windows 设备上完成「请求 → 独立脚本 → 导入」的完整真机验收。
- 浏览器中通过文件选择器上传大 ZIP 尚未实现；导入依赖本机路径或收件箱目录，适合 DSH 运行在用户本机的场景。
- 没有自动唤醒离线会话；导入完成后需要用户回到会话让 DSH 继续，或由 DSH 在下一轮调用 `offline_transfer` 的 `status`。
