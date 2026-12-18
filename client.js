/**
 * Browser half of dsh-offline-transfer.
 *
 * The sidebar page has two tabs: the offline device creates/imports bundles,
 * while the online device imports request bundles, downloads them through the
 * Host service and exports result bundles. All file operations stay on the
 * Host; this module only drives the authenticated routes and renders state.
 */
window.__ModuleLoader__.load({
  id: 'dsh-offline-transfer',
  factory(require) {
    const React = require('react')
    const { useCallback, useEffect, useRef, useState } = React
    const h = React.createElement

    const NS = 'offline-transfer-ui'
    const PANEL_ID = 'offline-transfer'
    const API = '/api/offline-transfer'
    const POLL_MS = 1800

    const zh = {
      'nav.label': '离线资源',
      'title': '离线资源接力',
      'subtitle': '当离线设备的会话需要联网下载 Python 包、exe 或库而失败时，把需求打包带到联网电脑下载，再把结果带回离线设备继续任务。',
      'storage.title': '插件目录',
      'storage.hint': '在文件资源管理器中打开下方显示的路径即可。把资源包复制到收件箱，或在下方的路径输入框中指定位置。',
      'storage.root': '插件目录',
      'storage.inbox': '收件箱',
      'storage.outbox': '输出目录',
      'common.refresh': '刷新',
      'common.download': '下载',
      'common.import': '导入',
      'common.importAll': '导入全部',
      'common.loading': '正在加载…',
      'common.close': '关闭',
      'common.none': '暂无',
      'common.retry': '重试',
      'common.files': '{count} 个文件',
      'state.error': '无法读取离线资源状态：{error}',
      'action.error': '操作失败：{error}',
      'tabs.label': '离线资源处理方向',
      'tabs.offline': '离线设备',
      'tabs.online': '联网设备',
      'offline.introTitle': '从这台离线设备发起或接收资源',
      'offline.intro': '会话里的下载失败后，DSH 会把需要的资源登记为请求，并在输出目录生成请求压缩包。把请求压缩包带到联网电脑处理，再把下载结果带回这台电脑导入。',
      'offline.steps': '① 会话登记需求 → ② 请求包带到联网电脑 → ③ 结果包带回 → ④ 在这里导入 → ⑤ 回到会话继续',
      'offline.requestsTitle': '本机请求包（{count}）',
      'offline.requestsHint': '这些请求由离线设备生成。点击“下载请求包”保存 ZIP，也可以直接从输出目录复制。',
      'offline.noRequests': '还没有离线资源请求。当会话中的联网下载失败时，DSH 可以调用 offline_transfer 创建请求；也可以请 DSH 为当前任务登记需要的资源。',
      'offline.requestZipMissing': '请求包缺失',
      'offline.awaitingResult': '等待结果',
      'offline.receivedCount': '已收到 {count} 个结果',
      'offline.downloadRequest': '下载请求包',
      'offline.receivedTitle': '已导入的资源（{count}）',
      'offline.receivedHint': '这些文件已通过校验并放到本机。Python 包可以使用显示的离线安装命令安装，exe 和库可以直接使用下列本地路径。',
      'offline.noReceived': '还没有导入结果。把结果 ZIP 或脚本生成的 downloaded 文件夹复制到收件箱，或填写下方路径导入。',
      'offline.importTitle': '导入下载结果',
      'offline.importHint': '支持联网 DSH 导出的结果 ZIP、解压后的结果文件夹，以及独立下载脚本生成的 downloaded 文件夹。',
      'offline.resultPathLabel': '结果包路径（这台电脑上的 ZIP 或文件夹）',
      'offline.resultPathPlaceholder': '例如 C:\\Users\\me\\Downloads\\offline-result-req-....zip 或 ...\\downloaded',
      'offline.importResult': '导入结果',
      'offline.resultImported': '结果已导入：{title}（{status}）',
      'offline.requestImported': '请求已导入：{title}（{count} 项）。请在“联网设备”中下载并导出。',
      'offline.nothingImported': '收件箱里没有可导入的请求包或结果包。',
      'offline.importErrors': '{count} 项没有导入成功',
      'offline.importedAt': '导入时间：{time}',
      'offline.requestIdLabel': '请求 {id}',
      'offline.resultIdLabel': '结果 {id}',
      'offline.itemCount': '{count} 项',
      'offline.localFolder': '本地目录',
      'offline.installCommand': '离线安装命令',
      'offline.missingFile': '文件缺失',
      'offline.importedFrom': '来源：{name}',
      'offline.itemFailed': '失败原因：{error}',
      'offline.resultReadme': '重新处理该请求可以再次导出缺失的条目。',
      'online.introTitle': '在联网电脑上下载并导出',
      'online.intro': '导入离线设备生成的请求包。插件使用这台电脑的网络下载对应文件：Python 包通过 pip 下载目标平台 wheel（含依赖闭包），直接 URL 逐一下载并校验。生成结果包后再带回离线设备。',
      'online.steps': '① 导入请求包 → ② 下载并导出 → ③ 下载结果包 → ④ 复制回离线设备导入',
      'online.requestsTitle': '已导入的请求（{count}）',
      'online.requestsHint': '开始前请确认这台电脑可以访问互联网。处理过程不会安装 Python 包，只下载 wheel。',
      'online.noRequests': '还没有导入请求。把离线设备的请求 ZIP 放入收件箱并导入，或在下方填写本机路径。',
      'online.process': '下载并导出',
      'online.reprocess': '重新下载',
      'online.processing': '正在下载…',
      'online.downloadResult': '下载结果包',
      'online.resultReady': '结果包已生成',
      'online.resultStatus': '结果：{status}（{downloaded}/{total} 成功）',
      'online.failedItems': '{count} 项失败',
      'online.importedAt': '导入时间：{time}',
      'online.source': '来源：{name}',
      'online.importTitle': '导入请求包',
      'online.importHint': '支持离线设备导出的请求 ZIP、解压后的请求文件夹，以及包含脚本结果 downloaded 的请求文件夹。',
      'online.requestPathLabel': '请求包路径（这台电脑上的 ZIP 或文件夹）',
      'online.requestPathPlaceholder': '例如 D:\\transfer\\offline-request-req-....zip',
      'online.importRequest': '导入请求',
      'online.processStarted': '已开始下载，进度会自动刷新。',
      'online.processFailed': '下载失败：{error}',
      'online.reuseNotice': '已有完整结果，直接下载即可。',
      'inbox.title': '收件箱（{count}）',
      'inbox.hint': '把请求包或结果包复制到这个目录，或在上方路径框填写任意本机位置。目录里现有的条目：',
      'inbox.empty': '收件箱为空。',
      'inbox.file': 'ZIP',
      'inbox.folder': '文件夹',
      'inbox.importDone': '已导入收件箱中的 {count} 个条目。',
      'inbox.importErrors': '收件箱中有 {count} 个条目导入失败。',
      'job.running': '正在处理 {done}/{total}：{current}',
      'job.failed': '任务失败：{error}',
      'status.complete': '完整',
      'status.partial': '部分成功',
      'status.failed': '失败',
      'status.imported': '待处理',
      'status.processing': '处理中',
      'status.error': '处理出错',
      'status.waiting': '等待结果',
      'status.received': '已有结果',
      'itemStatus.downloaded': '已下载',
      'itemStatus.failed': '失败',
      'kind.python': 'Python 包',
      'kind.url': '直接下载',
    }

    const en = {
      'nav.label': 'Offline resources',
      'title': 'Offline resource relay',
      'subtitle': 'When a session on the offline device needs Python packages, executables or libraries from the internet and the download fails, bundle the request for an online computer, then bring the downloaded result back and continue the task.',
      'storage.title': 'Plugin folders',
      'storage.hint': 'Open the paths below in File Explorer. Copy bundles into the inbox, or point to any local path below.',
      'storage.root': 'Plugin folder',
      'storage.inbox': 'Inbox',
      'storage.outbox': 'Outbox',
      'common.refresh': 'Refresh',
      'common.download': 'Download',
      'common.import': 'Import',
      'common.importAll': 'Import all',
      'common.loading': 'Loading…',
      'common.close': 'Close',
      'common.none': 'None',
      'common.retry': 'Retry',
      'common.files': '{count} file(s)',
      'state.error': 'Could not read offline-resource state: {error}',
      'action.error': 'Action failed: {error}',
      'tabs.label': 'Offline resource direction',
      'tabs.offline': 'Offline device',
      'tabs.online': 'Online device',
      'offline.introTitle': 'Create or receive resources on this offline device',
      'offline.intro': 'After a download fails in a session, DSH records the resources it needs as a request and writes a request archive to the outbox. Carry that archive to an online computer, then bring the downloaded result back and import it here.',
      'offline.steps': '1 Record the request in a session → 2 Copy the request to an online computer → 3 Bring the result back → 4 Import it here → 5 Return to the session',
      'offline.requestsTitle': 'Local request bundles ({count})',
      'offline.requestsHint': 'These requests were created on the offline device. Download the ZIP or copy it from the outbox.',
      'offline.noRequests': 'No offline-resource requests yet. After an internet download fails, DSH can call offline_transfer to create one; you can also ask DSH to record the resources a task needs.',
      'offline.requestZipMissing': 'Request archive missing',
      'offline.awaitingResult': 'Waiting for result',
      'offline.receivedCount': '{count} result(s) received',
      'offline.downloadRequest': 'Download request',
      'offline.receivedTitle': 'Imported resources ({count})',
      'offline.receivedHint': 'These files were verified and placed on this computer. Python packages can be installed with the offline command shown; executables and libraries are ready at their local paths.',
      'offline.noReceived': 'No result has been imported yet. Copy a result ZIP or a script-generated downloaded folder into the inbox, or enter a path below.',
      'offline.importTitle': 'Import a downloaded result',
      'offline.importHint': 'Accepts a result ZIP exported by an online DSH, an extracted result folder, or the downloaded folder produced by the standalone script.',
      'offline.resultPathLabel': 'Result bundle path (ZIP or folder on this computer)',
      'offline.resultPathPlaceholder': 'For example C:\\Users\\me\\Downloads\\offline-result-req-....zip or ...\\downloaded',
      'offline.importResult': 'Import result',
      'offline.resultImported': 'Result imported: {title} ({status})',
      'offline.requestImported': 'Request imported: {title} ({count} items). Download and export it under “Online device”.',
      'offline.nothingImported': 'The inbox has no request or result bundles to import.',
      'offline.importErrors': '{count} item(s) failed to import',
      'offline.importedAt': 'Imported: {time}',
      'offline.requestIdLabel': 'Request {id}',
      'offline.resultIdLabel': 'Result {id}',
      'offline.itemCount': '{count} item(s)',
      'offline.localFolder': 'Local folder',
      'offline.installCommand': 'Offline install command',
      'offline.missingFile': 'File missing',
      'offline.importedFrom': 'Source: {name}',
      'offline.itemFailed': 'Reason: {error}',
      'offline.resultReadme': 'Process the request again to retry the missing items.',
      'online.introTitle': 'Download and export on an online computer',
      'online.intro': 'Import a request bundle created by the offline device. This computer downloads the files: Python packages through pip as wheels for the target platform (including dependencies), direct URLs one by one with checksum verification. Export the result bundle and carry it back.',
      'online.steps': '1 Import a request → 2 Download and export → 3 Download the result → 4 Copy it back to the offline device',
      'online.requestsTitle': 'Imported requests ({count})',
      'online.requestsHint': 'Make sure this computer can reach the internet. Processing does not install Python packages; it only downloads wheels.',
      'online.noRequests': 'No request imported yet. Put the offline device’s request ZIP into the inbox and import it, or enter a local path below.',
      'online.process': 'Download and export',
      'online.reprocess': 'Download again',
      'online.processing': 'Downloading…',
      'online.downloadResult': 'Download result',
      'online.resultReady': 'Result archive ready',
      'online.resultStatus': 'Result: {status} ({downloaded}/{total} succeeded)',
      'online.failedItems': '{count} failed',
      'online.importedAt': 'Imported: {time}',
      'online.source': 'Source: {name}',
      'online.importTitle': 'Import a request bundle',
      'online.importHint': 'Accepts a request ZIP exported by the offline device, an extracted request folder, or a request folder containing the script’s downloaded result.',
      'online.requestPathLabel': 'Request bundle path (ZIP or folder on this computer)',
      'online.requestPathPlaceholder': 'For example D:\\transfer\\offline-request-req-....zip',
      'online.importRequest': 'Import request',
      'online.processStarted': 'Download started; progress refreshes automatically.',
      'online.processFailed': 'Download failed: {error}',
      'online.reuseNotice': 'A complete result already exists; download it directly.',
      'inbox.title': 'Inbox ({count})',
      'inbox.hint': 'Copy request or result bundles into this folder, or point to any local location above. Entries currently here:',
      'inbox.empty': 'The inbox is empty.',
      'inbox.file': 'ZIP',
      'inbox.folder': 'Folder',
      'inbox.importDone': 'Imported {count} inbox entr(ies).',
      'inbox.importErrors': '{count} inbox entr(ies) failed to import.',
      'job.running': 'Processing {done}/{total}: {current}',
      'job.failed': 'Job failed: {error}',
      'status.complete': 'Complete',
      'status.partial': 'Partial',
      'status.failed': 'Failed',
      'status.imported': 'Pending',
      'status.processing': 'Processing',
      'status.error': 'Error',
      'status.waiting': 'Waiting for result',
      'status.received': 'Result received',
      'itemStatus.downloaded': 'Downloaded',
      'itemStatus.failed': 'Failed',
      'kind.python': 'Python package',
      'kind.url': 'Direct download',
    }

    const CSS = `
.dft-page { height: 100%; overflow-y: auto; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); }
.dft-shell { box-sizing: border-box; max-width: 1080px; margin: 0 auto; padding: 24px 28px 56px; display: flex; flex-direction: column; gap: 14px; }
.dft-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; }
.dft-header h1 { margin: 0; font-size: 22px; line-height: 1.3; font-weight: 600; letter-spacing: -0.01em; }
.dft-subtitle { margin: 6px 0 0; max-width: 820px; font-size: 13px; line-height: 1.65; color: var(--dsw-alias-label-secondary); }
.dft-card { box-sizing: border-box; border: 1px solid var(--dsw-alias-border-l3); border-radius: 12px; background: var(--dsw-alias-bg-layer-1); padding: 14px 16px; display: flex; flex-direction: column; gap: 11px; }
.dft-card h2 { margin: 0; font-size: 13px; font-weight: 600; }
.dft-hint { margin: 0; font-size: 12px; line-height: 1.6; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.dft-paths { display: grid; grid-template-columns: minmax(96px, auto) minmax(0, 1fr); gap: 7px 14px; margin: 0; font-size: 12px; line-height: 1.5; }
.dft-paths dt { color: var(--dsw-alias-label-secondary); }
.dft-paths dd { margin: 0; min-width: 0; }
.dft-code { display: inline-block; max-width: 100%; padding: 1px 5px; border-radius: 5px; background: var(--dsw-alias-bg-module-platform); color: var(--dsw-alias-label-primary); font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace); font-size: 11.5px; line-height: 1.55; white-space: normal; overflow-wrap: anywhere; user-select: text; }
.dft-tabs { display: inline-flex; align-self: flex-start; gap: 2px; padding: 3px; border: 1px solid var(--dsw-alias-border-l3); border-radius: 10px; background: var(--dsw-alias-bg-module-platform); }
.dft-tab { padding: 5px 16px; border: 1px solid transparent; border-radius: 7px; background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 13px; line-height: 18px; cursor: pointer; }
.dft-tab:hover { color: var(--dsw-alias-label-primary); }
.dft-tab.is-active { border-color: var(--dsw-alias-border-l3); background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font-weight: 600; }
.dft-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.dft-btn { display: inline-flex; align-items: center; justify-content: center; padding: 6px 10px; border: 1px solid var(--dsw-alias-border-l3); border-radius: 8px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; line-height: 18px; white-space: nowrap; cursor: pointer; }
.dft-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.dft-btn:disabled { opacity: 0.5; cursor: default; }
.dft-btn-primary { border-color: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary)); background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary)); color: var(--dsw-alias-label-primary-foreground); }
.dft-btn-primary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover, var(--dsw-alias-brand-primary)); opacity: 0.95; }
.dft-btn-small { padding: 4px 8px; font-size: 12px; }
.dft-btn-danger { border-color: var(--dsw-alias-state-error-primary); color: var(--dsw-alias-state-error-primary); background: transparent; }
.dft-input { box-sizing: border-box; width: 100%; height: 34px; padding: 0 10px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font: inherit; font-size: 12.5px; }
.dft-input::placeholder { color: var(--dsw-alias-label-secondary); opacity: 0.75; }
.dft-input:focus { outline: none; border-color: var(--dsw-alias-brand-primary); }
.dft-form-row { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 8px; }
.dft-form-field { flex: 1 1 320px; min-width: 180px; display: flex; flex-direction: column; gap: 5px; }
.dft-form-field label { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.dft-message { margin: 0; padding: 10px 13px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 10px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-secondary); font-size: 12.5px; line-height: 1.55; overflow-wrap: anywhere; }
.dft-message-ok { border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 50%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 8%, var(--dsw-alias-bg-layer-1)); color: var(--dsw-alias-label-primary); }
.dft-message-error { border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 50%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 7%, var(--dsw-alias-bg-layer-1)); color: var(--dsw-alias-label-primary); }
.dft-message-info { border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 35%, transparent); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 6%, var(--dsw-alias-bg-layer-1)); color: var(--dsw-alias-label-primary); }
.dft-steps { margin: 0; font-size: 12.5px; line-height: 1.7; color: var(--dsw-alias-label-primary); }
.dft-list { display: flex; flex-direction: column; border: 1px solid var(--dsw-alias-border-l3); border-radius: 12px; background: var(--dsw-alias-bg-layer-1); overflow: hidden; }
.dft-item { border-bottom: 1px solid var(--dsw-alias-border-l2); }
.dft-item:last-child { border-bottom: 0; }
.dft-row { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; padding: 13px 16px; }
.dft-row-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 6px; }
.dft-row-head { display: flex; flex-wrap: wrap; align-items: center; gap: 7px; }
.dft-row-title { font-size: 14px; line-height: 1.35; font-weight: 600; overflow-wrap: anywhere; }
.dft-row-actions { flex: 0 0 auto; display: flex; flex-direction: column; align-items: flex-end; gap: 7px; }
.dft-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.dft-badge { display: inline-flex; align-items: center; min-height: 18px; box-sizing: border-box; padding: 1px 7px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 999px; background: var(--dsw-alias-bg-module-platform); color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 16px; white-space: nowrap; }
.dft-badge-ok { border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 55%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 12%, transparent); color: var(--dsw-alias-label-primary); }
.dft-badge-warn { border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 55%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 14%, transparent); color: var(--dsw-alias-state-warn-label); }
.dft-badge-error { border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 55%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, transparent); color: var(--dsw-alias-label-primary); }
.dft-badge-brand { border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 45%, transparent); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 8%, transparent); color: var(--dsw-alias-label-primary); }
.dft-subitem { border-top: 1px solid var(--dsw-alias-border-l2); padding: 11px 16px 13px; display: flex; flex-direction: column; gap: 8px; background: var(--dsw-alias-bg-base); }
.dft-subitem-head { display: flex; flex-wrap: wrap; align-items: center; gap: 7px; }
.dft-subitem-title { font-size: 12.5px; line-height: 1.4; font-weight: 600; overflow-wrap: anywhere; }
.dft-kv { margin: 0; display: grid; grid-template-columns: minmax(92px, auto) minmax(0, 1fr); gap: 5px 12px; font-size: 12px; line-height: 1.5; }
.dft-kv dt { color: var(--dsw-alias-label-secondary); }
.dft-kv dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
.dft-file { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 9px; padding: 5px 8px; border-radius: 7px; background: var(--dsw-alias-bg-module-platform); font-size: 11.5px; line-height: 1.55; }
.dft-file-size { color: var(--dsw-alias-label-secondary); white-space: nowrap; }
.dft-file-missing { color: var(--dsw-alias-state-error-primary); white-space: nowrap; }
.dft-error-line { margin: 0; font-size: 12px; line-height: 1.55; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.dft-progress { position: relative; height: 6px; overflow: hidden; border-radius: 999px; background: var(--dsw-alias-bg-module-platform); }
.dft-progress-fill { width: 34%; height: 100%; border-radius: inherit; background: var(--dsw-alias-brand-primary); animation: dft-indeterminate 1.25s ease-in-out infinite; }
.dft-progress-fill.is-measured { width: var(--dft-progress, 34%); animation: none; }
.dft-progress-fill.is-done { width: 100%; animation: none; background: var(--dsw-alias-state-success-primary); }
.dft-progress-fill.is-error { width: 100%; animation: none; background: var(--dsw-alias-state-error-primary); }
@keyframes dft-indeterminate { 0% { transform: translateX(-110%); } 100% { transform: translateX(320%); } }
@media (prefers-reduced-motion: reduce) { .dft-progress-fill { animation: none; width: 60%; } }
.dft-empty { padding: 24px 16px; text-align: center; margin: 0; }
.dft-inbox-list { display: flex; flex-direction: column; gap: 6px; }
.dft-inbox-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 10px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 9px; background: var(--dsw-alias-bg-base); }
.dft-inbox-main { min-width: 0; display: flex; flex-wrap: wrap; align-items: center; gap: 7px; font-size: 12.5px; }
.dft-inbox-name { overflow-wrap: anywhere; }
.dft-loading { margin: 0; font-size: 13px; color: var(--dsw-alias-label-secondary); }
.dft-error-box { border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 50%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 7%, var(--dsw-alias-bg-layer-1)); }
@media (max-width: 760px) {
  .dft-shell { padding: 16px 14px 40px; gap: 12px; }
  .dft-row { flex-direction: column; gap: 10px; }
  .dft-row-actions { align-items: flex-start; flex-direction: row; flex-wrap: wrap; }
  .dft-header h1 { font-size: 19px; }
  .dft-card { padding: 12px; }
  .dft-row { padding: 12px; }
  .dft-form-row .dft-btn { width: 100%; }
  .dft-paths { grid-template-columns: 1fr; gap: 2px; }
  .dft-paths dt { margin-top: 6px; }
}
`

    function formatBytes(bytes) {
      const value = Number(bytes)
      if (!Number.isFinite(value) || value < 0) return '—'
      if (value < 1024) return `${value} B`
      if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
      if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`
      return `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`
    }

    function formatTime(value, localeId) {
      if (!value) return '—'
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return String(value)
      try {
        return new Intl.DateTimeFormat(localeId || undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date)
      } catch {
        return date.toLocaleString()
      }
    }

    async function requestJson(url, options) {
      const response = await fetch(url, {
        cache: 'no-store',
        credentials: 'same-origin',
        ...options,
        headers: {
          accept: 'application/json',
          ...(options?.headers ?? {}),
        },
      })
      let data
      try {
        data = await response.json()
      } catch {
        throw new Error(`HTTP ${response.status}`)
      }
      if (!response.ok || data === null || typeof data !== 'object' || data.ok === false) {
        const error = new Error(typeof data?.error === 'string' && data.error !== '' ? data.error : `HTTP ${response.status}`)
        if (typeof data?.code === 'string') error.code = data.code
        throw error
      }
      return data
    }

    async function downloadBundle(type, id, fallbackName) {
      const response = await fetch(`${API}/download?type=${encodeURIComponent(type)}&id=${encodeURIComponent(id)}`, {
        credentials: 'same-origin',
        cache: 'no-store',
      })
      if (!response.ok) {
        let message = `HTTP ${response.status}`
        try {
          const data = await response.json()
          if (typeof data?.error === 'string' && data.error !== '') message = data.error
        } catch {
          // Keep the HTTP status.
        }
        throw new Error(message)
      }
      const blob = await response.blob()
      const objectUrl = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = objectUrl
      anchor.download = fallbackName || 'offline-transfer-bundle.zip'
      anchor.style.display = 'none'
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 30000)
    }

    function OfflineIcon({ size = 20 }) {
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        'aria-hidden': 'true',
      },
        h('rect', { x: 3.2, y: 5.5, width: 7.2, height: 6.2, rx: 1.4, stroke: 'currentColor', strokeWidth: 1.5 }),
        h('rect', { x: 13.6, y: 12.3, width: 7.2, height: 6.2, rx: 1.4, stroke: 'currentColor', strokeWidth: 1.5 }),
        h('path', {
          d: 'M5.6 14.2v2.6a1.4 1.4 0 0 0 1.4 1.4h4.4m-2.1-1.9 2.2 1.9-2.2 1.9M18.4 9.8V7.2a1.4 1.4 0 0 0-1.4-1.4h-4.4m2.1 1.9L12.5 5.8l2.2-1.9',
          stroke: 'currentColor',
          strokeWidth: 1.5,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
      )
    }

    function resultBadgeClass(status) {
      if (status === 'complete') return 'dft-badge dft-badge-ok'
      if (status === 'partial') return 'dft-badge dft-badge-warn'
      return 'dft-badge dft-badge-error'
    }

    function itemBadgeClass(status) {
      return status === 'downloaded' ? 'dft-badge dft-badge-ok' : 'dft-badge dft-badge-error'
    }

    function OfflineTransferPage({ ctx }) {
      const [state, setState] = useState(null)
      const [stateError, setStateError] = useState('')
      const [localeTick, setLocaleTick] = useState(0)
      const [tab, setTab] = useState('offline')
      const [busy, setBusy] = useState('')
      const [message, setMessage] = useState(null)
      const [offlinePath, setOfflinePath] = useState('')
      const [onlinePath, setOnlinePath] = useState('')
      const [loading, setLoading] = useState(true)
      const offlineTabRef = useRef(null)
      const onlineTabRef = useRef(null)
      const tabRefs = useRef({ offline: offlineTabRef, online: onlineTabRef })
      const refreshRef = useRef(0)
      const t = ctx.locale.bind(NS)
      const localeSnapshot = ctx.locale.getSnapshot?.()
      const localeId = localeSnapshot?.active ?? localeSnapshot?.locale ?? 'zh'

      useEffect(() => {
        if (typeof ctx.locale?.subscribe !== 'function') return undefined
        return ctx.locale.subscribe(() => setLocaleTick((value) => value + 1))
      }, [ctx])

      const refresh = useCallback(async () => {
        const ticket = ++refreshRef.current
        try {
          const data = await requestJson(`${API}/state`)
          if (ticket !== refreshRef.current) return
          setState(data)
          setStateError('')
        } catch (error) {
          if (ticket !== refreshRef.current) return
          setStateError(String(error?.message ?? error))
        } finally {
          if (ticket === refreshRef.current) setLoading(false)
        }
      }, [])

      useEffect(() => {
        refresh()
        const timer = window.setInterval(() => { refresh() }, POLL_MS)
        return () => window.clearInterval(timer)
      }, [refresh])

      const setNotice = (kind, text) => setMessage({ kind, text })

      const runAction = async (key, payload, onSuccess) => {
        if (busy !== '') return
        setBusy(key)
        setNotice(null)
        try {
          const data = await requestJson(`${API}/action`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          })
          await refresh()
          if (onSuccess) onSuccess(data)
        } catch (error) {
          setNotice('error', t('action.error', { error: String(error?.message ?? error) }))
        } finally {
          setBusy('')
        }
      }

      const importSummary = (data) => {
        const imports = Array.isArray(data?.imports) ? data.imports : []
        const errors = Array.isArray(data?.errors) ? data.errors : []
        if (imports.length === 0 && errors.length === 0) {
          setNotice('info', t('offline.nothingImported'))
          return
        }
        const lines = []
        for (const item of imports) {
          if (item.type === 'result') {
            lines.push(t('offline.resultImported', {
              title: item.title || item.requestId,
              status: t(`status.${item.status}`),
            }))
          } else if (item.type === 'request') {
            lines.push(t('offline.requestImported', { title: item.title || item.requestId, count: String(item.itemCount ?? '?') }))
          }
        }
        if (errors.length > 0) {
          lines.push(t('offline.importErrors', { count: String(errors.length) }))
          for (const issue of errors.slice(0, 3)) lines.push(issue.error || issue.name || '?')
        }
        setNotice(errors.length > 0 ? 'error' : 'ok', lines.join(' '))
      }

      const importPath = (which) => {
        const value = (which === 'offline' ? offlinePath : onlinePath).trim()
        if (value === '') return
        runAction(`import-${which}`, { action: 'import', path: value }, (data) => {
          importSummary(data)
          if (which === 'offline') setOfflinePath('')
          else setOnlinePath('')
        })
      }

      const importInbox = () => {
        runAction('import-inbox', { action: 'import' }, (data) => {
          importSummary(data)
        })
      }

      const importInboxEntry = (entry) => {
        runAction(`import-${entry.path}`, { action: 'import', path: entry.path }, (data) => {
          importSummary(data)
        })
      }

      const startProcess = (request, force) => {
        runAction(`process-${request.id}`, { action: 'process', requestId: request.id, force: force === true }, (data) => {
          const job = data?.job ?? {}
          if (job.status === 'failed') {
            setNotice('error', t('online.processFailed', { error: job.error || '?' }))
          } else if (job.reused) {
            setNotice('info', t('online.reuseNotice'))
          } else {
            setNotice('info', t('online.processStarted'))
          }
        })
      }

      const downloadRequest = async (request) => {
        try {
          await downloadBundle('request', request.id, request.zipFileName)
        } catch (error) {
          setNotice('error', t('action.error', { error: String(error?.message ?? error) }))
        }
      }

      const downloadResult = async (request) => {
        try {
          await downloadBundle('result', request.id, request.result?.zipFileName)
        } catch (error) {
          setNotice('error', t('action.error', { error: String(error?.message ?? error) }))
        }
      }

      const selectTab = (next) => {
        setTab(next)
        const ref = next === 'offline' ? offlineTabRef.current : onlineTabRef.current
        if (ref?.focus) ref.focus()
      }

      const onTabKeyDown = (event) => {
        const order = ['offline', 'online']
        const current = Math.max(0, order.indexOf(tab))
        let next = null
        if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = order[(current + 1) % order.length]
        else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = order[(current - 1 + order.length) % order.length]
        else if (event.key === 'Home') next = order[0]
        else if (event.key === 'End') next = order[order.length - 1]
        if (next) {
          event.preventDefault()
          selectTab(next)
        }
      }

      const statusBadge = (status, t) => {
        if (status === 'complete') return 'dft-badge dft-badge-ok'
        if (status === 'partial') return 'dft-badge dft-badge-warn'
        if (status === 'failed' || status === 'error') return 'dft-badge dft-badge-error'
        if (status === 'processing' || status === 'imported') return 'dft-badge dft-badge-brand'
        return 'dft-badge'
      }

      const renderFiles = (item, t) => {
        if (!Array.isArray(item.files) || item.files.length === 0) return null
        return h('div', null,
          h('div', { className: 'dft-meta' }, t('common.files', { count: String(item.files.length) })),
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: '5px' } },
            item.files.map((file) => h('div', { className: 'dft-file', key: file.path },
              h('span', { className: 'dft-code' }, file.localPath),
              h('span', { className: 'dft-file-size' }, formatBytes(file.bytes)),
              file.exists === false ? h('span', { className: 'dft-file-missing' }, t('offline.missingFile')) : null,
            )),
          ),
        )
      }

      const renderReceived = (t) => {
        const received = state.received ?? []
        return h('section', { className: 'dft-card' },
          h('div', null,
            h('h2', null, t('offline.receivedTitle', { count: String(received.length) })),
            h('p', { className: 'dft-hint' }, t('offline.receivedHint')),
          ),
          received.length === 0
            ? h('p', { className: 'dft-hint' }, t('offline.noReceived'))
            : h('div', { className: 'dft-list' },
              received.map((record) => h('div', { className: 'dft-item', key: `${record.requestId}-${record.resultId}` },
                h('div', { className: 'dft-row' },
                  h('div', { className: 'dft-row-main' },
                    h('div', { className: 'dft-row-head' },
                      h('span', { className: 'dft-row-title' }, record.title),
                      h('span', { className: 'dft-badge' }, t(`status.${record.status}`)),
                      h('span', { className: 'dft-badge' }, t('offline.itemCount', { count: String(record.summary?.total ?? record.items.length) })),
                    ),
                    h('div', { className: 'dft-meta' },
                      h('span', null, t('offline.requestIdLabel', { id: record.requestId })),
                      h('span', null, t('offline.resultIdLabel', { id: record.resultId })),
                      h('span', null, t('offline.importedAt', { time: formatTime(record.receivedAt, localeId) })),
                    ),
                    h('div', { className: 'dft-meta' },
                      h('span', null, t('offline.localFolder')),
                      h('code', { className: 'dft-code' }, record.localPath),
                    ),
                    record.importedFrom ? h('div', { className: 'dft-meta' }, t('offline.importedFrom', { name: record.importedFrom })) : null,
                  ),
                ),
                (record.items ?? []).map((item) => h('div', { className: 'dft-subitem', key: item.id },
                  h('div', { className: 'dft-subitem-head' },
                    h('span', { className: itemBadgeClass(item.status) }, t(`itemStatus.${item.status}`)),
                    h('span', { className: 'dft-subitem-title' }, `${item.id} · ${item.name}`),
                    h('span', { className: 'dft-badge' }, t(item.kind === 'python' ? 'kind.python' : 'kind.url')),
                  ),
                  item.error ? h('p', { className: 'dft-error-line' }, t('offline.itemFailed', { error: item.error })) : null,
                  item.installCommand ? h('dl', { className: 'dft-kv' },
                    h('dt', null, t('offline.installCommand')),
                    h('dd', null, h('code', { className: 'dft-code' }, item.installCommand)),
                  ) : null,
                  renderFiles(item, t),
                )),
              )),
            ),
        )
      }

      const renderInbox = (t) => {
        const inbox = state.inbox ?? []
        return h('section', { className: 'dft-card' },
          h('div', { className: 'dft-header' },
            h('div', null,
              h('h2', null, t('inbox.title', { count: String(inbox.length) })),
              h('p', { className: 'dft-hint' }, t('inbox.hint')),
            ),
            inbox.length > 0 ? h('button', {
              type: 'button',
              className: 'dft-btn dft-btn-small',
              disabled: busy !== '',
              onClick: importInbox,
            }, busy === 'import-inbox' ? t('common.loading') : t('common.importAll')) : null,
          ),
          inbox.length === 0
            ? h('p', { className: 'dft-hint' }, t('inbox.empty'))
            : h('div', { className: 'dft-inbox-list' },
              inbox.map((entry) => h('div', { className: 'dft-inbox-row', key: entry.path },
                h('div', { className: 'dft-inbox-main' },
                  h('span', { className: 'dft-badge' }, entry.entryType === 'directory' ? t('inbox.folder') : t('inbox.file')),
                  h('span', { className: 'dft-inbox-name' }, entry.name),
                  entry.size !== null && entry.size !== undefined ? h('span', { className: 'dft-file-size' }, formatBytes(entry.size)) : null,
                ),
                h('button', {
                  type: 'button',
                  className: 'dft-btn dft-btn-small',
                  disabled: busy !== '',
                  onClick: () => importInboxEntry(entry),
                }, busy === `import-${entry.path}` ? t('common.loading') : t('common.import')),
              )),
            ),
        )
      }

      const renderOffline = (t) => {
        const requests = state.localRequests ?? []
        return h(React.Fragment, null,
          h('section', { className: 'dft-card' },
            h('h2', null, t('offline.introTitle')),
            h('p', { className: 'dft-hint' }, t('offline.intro')),
            h('p', { className: 'dft-steps' }, t('offline.steps')),
          ),
          h('section', { className: 'dft-card' },
            h('div', null,
              h('h2', null, t('offline.requestsTitle', { count: String(requests.length) })),
              h('p', { className: 'dft-hint' }, t('offline.requestsHint')),
            ),
            requests.length === 0
              ? h('p', { className: 'dft-hint' }, t('offline.noRequests'))
              : h('div', { className: 'dft-list' },
                requests.map((request) => h('div', { className: 'dft-item', key: request.id },
                  h('div', { className: 'dft-row' },
                    h('div', { className: 'dft-row-main' },
                      h('div', { className: 'dft-row-head' },
                        h('span', { className: 'dft-row-title' }, request.title),
                        h('span', { className: request.receivedCount > 0 ? 'dft-badge dft-badge-ok' : 'dft-badge' },
                          request.receivedCount > 0
                            ? t('offline.receivedCount', { count: String(request.receivedCount) })
                            : t('offline.awaitingResult')),
                      ),
                      h('div', { className: 'dft-meta' },
                        h('span', null, t('offline.requestIdLabel', { id: request.id })),
                        h('span', null, formatTime(request.createdAt, localeId)),
                        h('span', null, t('offline.itemCount', { count: String(request.itemCount) })),
                      ),
                      h('div', { className: 'dft-meta' },
                        request.items.map((item) => h('span', { className: 'dft-code', key: item.id }, `${item.id} ${item.name}`)),
                      ),
                      request.zipExists
                        ? h('div', { className: 'dft-meta' }, h('code', { className: 'dft-code' }, request.zipPath))
                        : h('div', { className: 'dft-meta' }, h('span', { className: 'dft-badge dft-badge-error' }, t('offline.requestZipMissing'))),
                    ),
                    h('div', { className: 'dft-row-actions' },
                      h('button', {
                        type: 'button',
                        className: 'dft-btn dft-btn-primary',
                        disabled: !request.zipExists,
                        onClick: () => downloadRequest(request),
                      }, t('offline.downloadRequest')),
                    ),
                  ),
                )),
              ),
          ),
          h('section', { className: 'dft-card' },
            h('div', null,
              h('h2', null, t('offline.importTitle')),
              h('p', { className: 'dft-hint' }, t('offline.importHint')),
            ),
            h('div', { className: 'dft-form-row' },
              h('div', { className: 'dft-form-field' },
                h('label', { htmlFor: 'dft-offline-path' }, t('offline.resultPathLabel')),
                h('input', {
                  id: 'dft-offline-path',
                  className: 'dft-input',
                  type: 'text',
                  value: offlinePath,
                  placeholder: t('offline.resultPathPlaceholder'),
                  spellCheck: false,
                  disabled: busy !== '',
                  onChange: (event) => setOfflinePath(event.target.value),
                  onKeyDown: (event) => {
                    if (event.key === 'Enter') importPath('offline')
                  },
                }),
              ),
              h('button', {
                type: 'button',
                className: 'dft-btn dft-btn-primary',
                disabled: busy !== '' || offlinePath.trim() === '',
                onClick: () => importPath('offline'),
              }, busy === 'import-offline' ? t('common.loading') : t('offline.importResult')),
            ),
          ),
          renderInbox(t),
          renderReceived(t),
        )
      }

      const renderOnline = (t) => {
        const requests = state.onlineRequests ?? []
        const jobs = state.jobs ?? []
        return h(React.Fragment, null,
          h('section', { className: 'dft-card' },
            h('h2', null, t('online.introTitle')),
            h('p', { className: 'dft-hint' }, t('online.intro')),
            h('p', { className: 'dft-steps' }, t('online.steps')),
          ),
          h('section', { className: 'dft-card' },
            h('div', null,
              h('h2', null, t('online.importTitle')),
              h('p', { className: 'dft-hint' }, t('online.importHint')),
            ),
            h('div', { className: 'dft-form-row' },
              h('div', { className: 'dft-form-field' },
                h('label', { htmlFor: 'dft-online-path' }, t('online.requestPathLabel')),
                h('input', {
                  id: 'dft-online-path',
                  className: 'dft-input',
                  type: 'text',
                  value: onlinePath,
                  placeholder: t('online.requestPathPlaceholder'),
                  spellCheck: false,
                  disabled: busy !== '',
                  onChange: (event) => setOnlinePath(event.target.value),
                  onKeyDown: (event) => {
                    if (event.key === 'Enter') importPath('online')
                  },
                }),
              ),
              h('button', {
                type: 'button',
                className: 'dft-btn dft-btn-primary',
                disabled: busy !== '' || onlinePath.trim() === '',
                onClick: () => importPath('online'),
              }, busy === 'import-online' ? t('common.loading') : t('online.importRequest')),
            ),
          ),
          renderInbox(t),
          h('section', { className: 'dft-card' },
            h('div', null,
              h('h2', null, t('online.requestsTitle', { count: String(requests.length) })),
              h('p', { className: 'dft-hint' }, t('online.requestsHint')),
            ),
            requests.length === 0
              ? h('p', { className: 'dft-hint' }, t('online.noRequests'))
              : h('div', { className: 'dft-list' },
                requests.map((request) => {
                  const runningJob = jobs.find((job) => job.requestId === request.id && job.status === 'running')
                  const failedJob = jobs.find((job) => job.requestId === request.id && job.status === 'failed')
                  const processing = request.status === 'processing' || Boolean(runningJob)
                  const complete = request.status === 'complete' && request.result?.zipExists
                  return h('div', { className: 'dft-item', key: request.id },
                    h('div', { className: 'dft-row' },
                      h('div', { className: 'dft-row-main' },
                        h('div', { className: 'dft-row-head' },
                          h('span', { className: 'dft-row-title' }, request.title),
                          h('span', { className: statusBadge(request.status, t) }, t(`status.${request.status}`)),
                          request.result ? h('span', { className: 'dft-badge' },
                            t('online.resultStatus', {
                              status: t(`status.${request.result.status}`),
                              downloaded: String(request.result.summary?.downloaded ?? '?'),
                              total: String(request.result.summary?.total ?? '?'),
                            })) : null,
                        ),
                        h('div', { className: 'dft-meta' },
                          h('span', null, t('offline.requestIdLabel', { id: request.id })),
                          h('span', null, t('online.importedAt', { time: formatTime(request.importedAt, localeId) })),
                          h('span', null, t('offline.itemCount', { count: String(request.itemCount) })),
                          request.importedFrom ? h('span', null, t('online.source', { name: request.importedFrom })) : null,
                        ),
                        h('div', { className: 'dft-meta' },
                          request.items.map((item) => h('span', { className: 'dft-code', key: item.id }, `${item.id} ${item.name}`)),
                        ),
                        processing
                          ? h('div', null,
                            runningJob
                              ? h('div', { className: 'dft-meta' }, t('job.running', {
                                done: String(runningJob.progress?.done ?? 0),
                                total: String(runningJob.progress?.total ?? request.itemCount ?? '?'),
                                current: runningJob.progress?.current || '…',
                              }))
                              : h('div', { className: 'dft-meta' }, t('online.processing')),
                            h('div', { className: 'dft-progress' },
                              h('div', {
                                className: `dft-progress-fill${runningJob?.progress?.total > 0 ? ' is-measured' : ''}`,
                                style: runningJob?.progress?.total > 0
                                  ? { '--dft-progress': `${Math.round((runningJob.progress.done / runningJob.progress.total) * 100)}%` }
                                  : undefined,
                              }),
                            ),
                          )
                          : null,
                        failedJob && request.status !== 'processing'
                          ? h('p', { className: 'dft-error-line' }, t('job.failed', { error: failedJob.error || '?' }))
                          : null,
                        request.result?.zipExists
                          ? h('div', { className: 'dft-meta' },
                            h('span', null, t('online.resultReady')),
                            h('code', { className: 'dft-code' }, request.result.zipPath),
                          )
                          : null,
                      ),
                      h('div', { className: 'dft-row-actions' },
                        request.result?.zipExists
                          ? h('button', {
                            type: 'button',
                            className: 'dft-btn dft-btn-primary',
                            onClick: () => downloadResult(request),
                          }, t('online.downloadResult'))
                          : null,
                        h('button', {
                          type: 'button',
                          className: request.result?.zipExists ? 'dft-btn dft-btn-small' : 'dft-btn dft-btn-primary',
                          disabled: busy !== '' || processing,
                          onClick: () => startProcess(request, complete),
                        }, processing
                          ? t('online.processing')
                          : complete
                            ? t('online.reprocess')
                            : t('online.process')),
                      ),
                    ),
                    request.result && Array.isArray(request.result.items)
                      ? h('div', { className: 'dft-subitem' },
                        request.result.items.map((item) => h('div', { key: item.id },
                          h('div', { className: 'dft-subitem-head' },
                            h('span', { className: itemBadgeClass(item.status) }, t(`itemStatus.${item.status}`)),
                            h('span', { className: 'dft-subitem-title' }, `${item.id} · ${item.name}`),
                          ),
                          item.error ? h('p', { className: 'dft-error-line' }, t('offline.itemFailed', { error: item.error })) : null,
                        )),
                      )
                      : null,
                  )
                }),
              ),
          ),
        )
      }

      if (loading && state === null) {
        return h('div', { className: 'dft-page' }, h('div', { className: 'dft-shell' },
          h('p', { className: 'dft-loading' }, t('common.loading')),
        ))
      }

      const paths = state?.paths ?? {}
      const storagePath = paths.storageDir ?? state?.runtime?.storageDir ?? ''
      const inboxPath = paths.inboxDir ?? state?.runtime?.inboxDir ?? ''
      const outboxPath = paths.outboxDir ?? state?.runtime?.outboxDir ?? ''

      return h('div', { className: 'dft-page' },
        h('div', { className: 'dft-shell' },
          h('div', { className: 'dft-header' },
            h('div', null,
              h('h1', null, t('title')),
              h('p', { className: 'dft-subtitle' }, t('subtitle')),
            ),
            h('button', {
              type: 'button',
              className: 'dft-btn dft-btn-small',
              disabled: busy !== '',
              onClick: () => { refresh() },
            }, t('common.refresh')),
          ),
          stateError !== ''
            ? h('div', { className: 'dft-message dft-message-error dft-error-box', role: 'alert' }, t('state.error', { error: stateError }))
            : null,
          message
            ? h('div', {
              className: `dft-message ${message.kind === 'error' ? 'dft-message-error' : message.kind === 'ok' ? 'dft-message-ok' : 'dft-message-info'}`,
              role: message.kind === 'error' ? 'alert' : 'status',
            },
              h('div', null, message.text),
              h('div', { style: { marginTop: '6px' } },
                h('button', { type: 'button', className: 'dft-btn dft-btn-small', onClick: () => setMessage(null) }, t('common.close')),
              ),
            )
            : null,
          h('section', { className: 'dft-card' },
            h('div', null,
              h('h2', null, t('storage.title')),
              h('p', { className: 'dft-hint' }, t('storage.hint')),
            ),
            h('dl', { className: 'dft-paths' },
              h('dt', null, t('storage.root')),
              h('dd', null, h('code', { className: 'dft-code' }, storagePath)),
              h('dt', null, t('storage.inbox')),
              h('dd', null, h('code', { className: 'dft-code' }, inboxPath)),
              h('dt', null, t('storage.outbox')),
              h('dd', null, h('code', { className: 'dft-code' }, outboxPath)),
            ),
          ),
          h('div', { className: 'dft-tabs', role: 'tablist', 'aria-label': t('tabs.label') },
            h('button', {
              type: 'button',
              role: 'tab',
              id: 'dft-tab-offline',
              ref: offlineTabRef,
              'aria-controls': 'dft-panel-offline',
              'aria-selected': tab === 'offline',
              tabIndex: tab === 'offline' ? 0 : -1,
              className: `dft-tab${tab === 'offline' ? ' is-active' : ''}`,
              onClick: () => selectTab('offline'),
              onKeyDown: onTabKeyDown,
            }, t('tabs.offline')),
            h('button', {
              type: 'button',
              role: 'tab',
              id: 'dft-tab-online',
              ref: onlineTabRef,
              'aria-controls': 'dft-panel-online',
              'aria-selected': tab === 'online',
              tabIndex: tab === 'online' ? 0 : -1,
              className: `dft-tab${tab === 'online' ? ' is-active' : ''}`,
              onClick: () => selectTab('online'),
              onKeyDown: onTabKeyDown,
            }, t('tabs.online')),
          ),
          h('div', {
            role: 'tabpanel',
            id: `dft-panel-${tab}`,
            'aria-labelledby': `dft-tab-${tab}`,
            style: { display: 'contents' },
          }, tab === 'offline' ? renderOffline(t) : renderOnline(t)),
        ),
      )
    }

    function installStyles() {
      const style = document.createElement('style')
      style.setAttribute('data-dsh-offline-transfer', '')
      style.textContent = CSS
      document.head.appendChild(style)
      return () => { style.remove() }
    }

    function apply(ctx) {
      ctx.effect(() => installStyles(), 'dsh-offline-transfer: styles')
      ctx.effect(() => {
        const disposers = [
          ctx.locale.register(NS, 'zh', zh),
          ctx.locale.register(NS, 'en', en),
        ]
        return () => {
          for (const dispose of disposers) {
            try {
              dispose?.()
            } catch {
              // Ignore disposal after the locale service is gone.
            }
          }
        }
      }, 'dsh-offline-transfer: dictionaries')
      const translate = () => ctx.locale.bind(NS)

      ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: PANEL_ID,
        order: 6,
        label: () => translate()('nav.label'),
      }, OfflineIcon)), 'dsh-offline-transfer: sidebar panel')

      ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: PANEL_ID,
        inject: () => ({ ctx }),
      }, OfflineTransferPage)), 'dsh-offline-transfer: main page')
    }

    return {
      inject: ['slots', 'locale'],
      apply,
    }
  },
})
