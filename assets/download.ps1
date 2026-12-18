#requires -Version 5.1
<#
Download the resources of a dsh-offline-transfer request bundle on Windows.

Usage:
  powershell -NoProfile -ExecutionPolicy Bypass -File .\download.ps1
  powershell -NoProfile -ExecutionPolicy Bypass -File .\download.ps1 -OutputDir C:\temp\downloaded -Force

Direct URLs need only Windows PowerShell. Python package items use the local
`py -3 -m pip` or `python -m pip`; wheels are downloaded for the target
platform/Python recorded in the request, so the offline computer does not need
to build anything.
#>
[CmdletBinding()]
param(
  [string]$OutputDir,
  [switch]$Force
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

if ([string]::IsNullOrWhiteSpace($OutputDir)) {
  $OutputDir = Join-Path $PSScriptRoot 'downloaded'
}
$OutputDir = [System.IO.Path]::GetFullPath($OutputDir)

function Read-Utf8Text {
  param([string]$Path)
  $encoding = New-Object System.Text.UTF8Encoding($false)
  return [System.IO.File]::ReadAllText($Path, $encoding)
}

function Write-Utf8Text {
  param([string]$Path, [string]$Text)
  $encoding = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($Path, $Text, $encoding)
}

function Get-Sha256 {
  param([string]$Path)
  return (Get-FileHash -Algorithm SHA256 -LiteralPath $Path).Hash.ToLowerInvariant()
}

function Get-SafeName {
  param([string]$Value, [string]$Fallback = 'resource.bin')
  $name = [string]$Value
  if ([string]::IsNullOrWhiteSpace($name)) { $name = $Fallback }
  $name = [regex]::Replace($name, '[<>:"/\\|?*\x00-\x1F]', '_')
  $name = [regex]::Replace($name, '\s+', ' ')
  $name = $name.Trim()
  $name = [regex]::Replace($name, '^[. ]+|[. ]+$', '')
  if ($name -eq '' -or $name -eq '.' -or $name -eq '..') { $name = $Fallback }
  if ($name -match '^(?i)(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)') { $name = '_' + $name }
  if ($name.Length -gt 150) { $name = $name.Substring(0, 150) }
  $name = [regex]::Replace($name, '[. ]+$', '')
  if ($name -eq '') { $name = $Fallback }
  return $name
}

function Save-Url {
  param([string]$Url, [string]$Destination, [string]$ExpectedSha256)
  $temp = $Destination + '.part'
  $headers = @{ 'User-Agent' = 'dsh-offline-transfer/0.1.0' }
  $lastError = $null
  for ($attempt = 1; $attempt -le 3; $attempt++) {
    try {
      if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp -Force }
      Invoke-WebRequest -Uri $Url -OutFile $temp -UseBasicParsing -TimeoutSec 1800 -Headers $headers
      if (-not [string]::IsNullOrWhiteSpace($ExpectedSha256)) {
        $actual = Get-Sha256 -Path $temp
        if ($actual -ne $ExpectedSha256.ToLowerInvariant()) {
          throw ("SHA-256 mismatch: expected {0}, got {1}" -f $ExpectedSha256, $actual)
        }
      }
      Move-Item -LiteralPath $temp -Destination $Destination -Force
      return
    } catch {
      $lastError = $_.Exception.Message
      if (Test-Path -LiteralPath $temp) {
        Remove-Item -LiteralPath $temp -Force -ErrorAction SilentlyContinue
      }
      if ($attempt -lt 3) { Start-Sleep -Seconds (2 * $attempt) }
    }
  }
  throw ("download failed after 3 attempts: {0}" -f $lastError)
}

function Find-Pip {
  $candidates = @()
  if (-not [string]::IsNullOrWhiteSpace($env:DSH_OFFLINE_TRANSFER_PYTHON)) {
    $candidates += ,@($env:DSH_OFFLINE_TRANSFER_PYTHON)
  }
  $candidates += ,@('python3')
  $candidates += ,@('python')
  $candidates += ,@('py', '-3')
  foreach ($candidate in $candidates) {
    try {
      $exe = [string]$candidate[0]
      if ([string]::IsNullOrWhiteSpace($exe)) { continue }
      $command = Get-Command $exe -ErrorAction SilentlyContinue
      if ($null -eq $command) { continue }
      $prefix = @()
      if ($candidate.Length -gt 1) {
        $prefix = @($candidate[1..($candidate.Length - 1)])
      }
      $probeArgs = @($prefix + @('-m', 'pip', '--version'))
      $oldPreference = $ErrorActionPreference
      $ErrorActionPreference = 'Continue'
      & $exe @probeArgs *> $null
      $code = $LASTEXITCODE
      $ErrorActionPreference = $oldPreference
      if ($code -eq 0) {
        return ,$candidate
      }
    } catch {
      # Try the next interpreter.
    }
  }
  return $null
}

function Invoke-PipDownload {
  param([object[]]$Pip, [string[]]$ExtraArgs, [string]$Destination)
  $exe = [string]$Pip[0]
  $prefix = @()
  if ($Pip.Length -gt 1) {
    $prefix = @($Pip[1..($Pip.Length - 1)])
  }
  $baseArgs = @(
    '-m', 'pip',
    'download',
    '--dest', $Destination,
    '--disable-pip-version-check',
    '--no-input',
    '--progress-bar', 'off'
  )
  $allArgs = @($prefix + $baseArgs + $ExtraArgs)
  $oldPreference = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  $pipLines = @(& $exe @allArgs 2>&1 | Select-Object -Last 40)
  $code = $LASTEXITCODE
  $ErrorActionPreference = $oldPreference
  if ($code -ne 0) {
    $detail = (($pipLines | ForEach-Object { [string]$_ }) -join "`n").Trim()
    throw ("pip download failed (exit {0}): {1}" -f $code, $detail)
  }
}

function Get-FileRecords {
  param([string]$Root, [string]$RelativeDir)
  $rootFull = [System.IO.Path]::GetFullPath($Root)
  $records = @()
  if (-not (Test-Path -LiteralPath $rootFull)) { return $records }
  $files = @(Get-ChildItem -LiteralPath $rootFull -Recurse -File | Sort-Object FullName)
  foreach ($file in $files) {
    $relative = $file.FullName.Substring($rootFull.Length).TrimStart([char[]]@('\', '/')).Replace('\', '/')
    $records += [ordered]@{
      path = ($RelativeDir.TrimEnd('/') + '/' + $relative)
      filename = $file.Name
      bytes = [long]$file.Length
      sha256 = (Get-Sha256 -Path $file.FullName)
    }
  }
  return $records
}

try {
  if ($PSVersionTable.PSVersion.Major -lt 6) {
    try {
      [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    } catch {
      # Older Windows versions may already have TLS 1.2 enabled.
    }
  }

  $manifestPath = Join-Path $PSScriptRoot 'manifest.json'
  if (-not (Test-Path -LiteralPath $manifestPath)) {
    throw ("manifest.json was not found beside download.ps1: {0}" -f $manifestPath)
  }
  $manifest = ConvertFrom-Json -InputObject (Read-Utf8Text -Path $manifestPath)
  if ([string]$manifest.schema -ne 'dsh-offline-transfer/request/v1') {
    throw 'This bundle does not contain a dsh-offline-transfer request manifest.'
  }
  $pluginVersion = '0.1.0'
  if ($null -ne $manifest.generator -and $manifest.generator.version) {
    $pluginVersion = [string]$manifest.generator.version
  }

  if (Test-Path -LiteralPath $OutputDir) {
    if (-not $Force) {
      throw ("Output directory already exists: {0}. Use -Force to replace it." -f $OutputDir)
    }
    Remove-Item -LiteralPath $OutputDir -Recurse -Force
  }
  New-Item -ItemType Directory -Path (Join-Path $OutputDir 'payload') -Force | Out-Null

  $items = @($manifest.items)
  $resultItems = @()
  $pip = $null
  $pipChecked = $false
  foreach ($item in $items) {
    $itemId = [string]$item.id
    $entry = [ordered]@{
      id = $itemId
      kind = [string]$item.kind
      name = ([string]$item.name)
      status = 'failed'
      error = $null
      files = @()
    }
    $itemDir = Join-Path (Join-Path $OutputDir 'payload') (Get-SafeName -Value $itemId -Fallback 'item')
    Write-Host ("[dsh-offline-transfer] processing {0}: {1}" -f $itemId, $entry['name'])
    try {
      if ($entry['kind'] -eq 'python') {
        $requirements = @()
        if ($null -ne $item.requirements) {
          $requirements = @($item.requirements | ForEach-Object { [string]$_ })
        }
        $target = $item.target
        if ($null -eq $target) { $target = $manifest.target }
        $entry['requirements'] = $requirements
        $entry['target'] = $target
        $pythonDir = Join-Path $itemDir 'python'
        if (Test-Path -LiteralPath $pythonDir) { Remove-Item -LiteralPath $pythonDir -Recurse -Force }
        New-Item -ItemType Directory -Path $pythonDir -Force | Out-Null
        if (-not $pipChecked) {
          $pip = Find-Pip
          $pipChecked = $true
        }
        if ($null -eq $pip) {
          throw 'Python 3 with pip was not found on this computer. Install Python or process the request on an online DSH.'
        }
        if ($requirements.Count -eq 0) {
          throw 'The request item has no Python requirements.'
        }
        $pipArgs = @()
        if ($null -ne $target -and $target.python -and $target.platform -and $target.implementation -and $target.abi) {
          $pipArgs += @(
            '--only-binary=:all:',
            '--platform', [string]$target.platform,
            '--python-version', [string]$target.python,
            '--implementation', [string]$target.implementation,
            '--abi', [string]$target.abi
          )
        }
        if ($item.indexUrl) {
          $pipArgs += @('--index-url', [string]$item.indexUrl)
        }
        $pipArgs += $requirements
        Invoke-PipDownload -Pip $pip -ExtraArgs $pipArgs -Destination $pythonDir
        $files = @(Get-FileRecords -Root $pythonDir -RelativeDir ("payload/{0}/python" -f $itemId))
        if ($files.Count -eq 0) {
          throw 'pip reported success but no package files were downloaded.'
        }
        $entry['files'] = $files
        $entry['install'] = [ordered]@{
          type = 'python-offline'
          requirements = $requirements
          findLinks = ("payload/{0}/python" -f $itemId)
        }
      } elseif ($entry['kind'] -eq 'url') {
        $filename = Get-SafeName -Value ([string]$item.filename) -Fallback 'resource.bin'
        New-Item -ItemType Directory -Path $itemDir -Force | Out-Null
        $destination = Join-Path $itemDir $filename
        $expectedSha = $null
        if ($item.sha256) { $expectedSha = [string]$item.sha256 }
        Save-Url -Url ([string]$item.url) -Destination $destination -ExpectedSha256 $expectedSha
        $entry['files'] = @([ordered]@{
          path = ("payload/{0}/{1}" -f $itemId, $filename)
          filename = $filename
          bytes = [long](Get-Item -LiteralPath $destination).Length
          sha256 = (Get-Sha256 -Path $destination)
        })
      } else {
        throw ("Unsupported request item kind: {0}" -f $entry['kind'])
      }
      $entry['status'] = 'downloaded'
      $entry['error'] = $null
    } catch {
      $entry['status'] = 'failed'
      $entry['error'] = [string]$_.Exception.Message
      $entry['files'] = @()
      if (Test-Path -LiteralPath $itemDir) {
        Remove-Item -LiteralPath $itemDir -Recurse -Force -ErrorAction SilentlyContinue
      }
    }
    Write-Host ("  -> {0}" -f $entry['status'])
    $resultItems += $entry
  }

  $downloaded = @($resultItems | Where-Object { $_.status -eq 'downloaded' }).Count
  $failed = $resultItems.Count - $downloaded
  if ($failed -eq 0) {
    $status = 'complete'
  } elseif ($downloaded -gt 0) {
    $status = 'partial'
  } else {
    $status = 'failed'
  }
  $stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMddHHmmss')
  $randomPart = (Get-Random -Minimum 0 -Maximum 16777216).ToString('x6')
  $resultId = 'res-' + $stamp + '-' + $randomPart
  $createdAt = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
  $platformName = 'unknown'
  if ($env:OS -eq 'Windows_NT') { $platformName = 'win32' }

  $result = [ordered]@{
    schema = 'dsh-offline-transfer/result/v1'
    id = $resultId
    requestId = [string]$manifest.id
    requestTitle = [string]$manifest.title
    createdAt = $createdAt
    status = $status
    producer = [ordered]@{
      kind = 'download-script'
      name = 'dsh-offline-transfer'
      version = $pluginVersion
      platform = $platformName
    }
    items = $resultItems
    summary = [ordered]@{
      total = $resultItems.Count
      downloaded = $downloaded
      failed = $failed
    }
    errors = @()
  }
  $json = $result | ConvertTo-Json -Depth 12
  Write-Utf8Text -Path (Join-Path $OutputDir 'manifest.json') -Text ($json + "`n")
  Write-Host ("[dsh-offline-transfer] result: {0} ({1}/{2} downloaded)" -f $status, $downloaded, $resultItems.Count)
  Write-Host ("[dsh-offline-transfer] output: {0}" -f $OutputDir)
  if ($failed -gt 0) {
    exit 1
  }
  exit 0
} catch {
  Write-Host ("[dsh-offline-transfer] ERROR: {0}" -f $_.Exception.Message)
  exit 1
}
