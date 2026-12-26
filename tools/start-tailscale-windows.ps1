[CmdletBinding()]
param(
  [int]$ManagementPort = 5174,
  [int]$DevicePort = 5180,
  [int]$ServePort = 8443,
  [string]$DataDir = '',
  [switch]$Stop,
  [switch]$Status,
  [switch]$InstallAutostart,
  [switch]$RemoveAutostart,
  [string]$StartupDir = ''
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
if (-not $DataDir) { $DataDir = Join-Path $repo 'data\tailscale' }
$pidFile = Join-Path $DataDir 'server.pid'

function Get-RunningServerPid {
  if (Test-Path -LiteralPath $pidFile) {
    $raw = Get-Content -LiteralPath $pidFile -Raw -ErrorAction SilentlyContinue
    if ($raw -and $raw.Trim() -match '^\d+$') {
      $proc = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $raw.Trim()) -ErrorAction SilentlyContinue
      if ($proc -and $proc.Name -eq 'node.exe' -and $proc.CommandLine -match 'server\.mjs') { return [int]$raw.Trim() }
    }
  }
  return $null
}

function Get-StartupDir {
  if ($StartupDir) { return $StartupDir }
  return [Environment]::GetFolderPath('Startup')
}

function Find-Tailscale {
  $candidates = @(
    (Get-Command tailscale -ErrorAction SilentlyContinue).Source,
    'C:\Program Files\Tailscale\tailscale.exe',
    'C:\Program Files (x86)\Tailscale\tailscale.exe'
  ) | Where-Object { $_ -and (Test-Path -LiteralPath $_) }
  if ($candidates) { return $candidates[0] }
  return $null
}

$tailscale = Find-Tailscale

if ($Status) {
  $runningPid = Get-RunningServerPid
  if ($runningPid) {
    Write-Host "PhoneFloat 服务：运行中（PID $runningPid）"
    $healthy = $false
    try {
      $mgmtHealth = Invoke-RestMethod -UseBasicParsing -Uri "http://127.0.0.1:$ManagementPort/health" -TimeoutSec 2
      $deviceHealth = Invoke-RestMethod -UseBasicParsing -Uri "http://127.0.0.1:$DevicePort/health" -TimeoutSec 2
      $healthy = [bool]($mgmtHealth.ok -and $deviceHealth.ok)
    } catch { $healthy = $false }
    if ($healthy) {
      Write-Host "电脑控制台：http://127.0.0.1:$ManagementPort （健康检查通过）"
    } else {
      Write-Host "电脑控制台：http://127.0.0.1:$ManagementPort （健康检查失败，查看 $DataDir\server.err.log）"
    }
  } else {
    Write-Host 'PhoneFloat 服务：未运行'
  }
  if ($tailscale) {
    try {
      $ts = (& $tailscale status --json | ConvertFrom-Json)
      $dnsName = ([string]$ts.Self.DNSName).TrimEnd('.')
      Write-Host "Tailscale：$($ts.BackendState)  $dnsName"
      if ($dnsName.EndsWith('.ts.net')) {
        $suffix = if ($ServePort -eq 443) { '' } else { ":$ServePort" }
        Write-Host "手机配对地址：https://$dnsName$suffix"
      }
    } catch { Write-Host 'Tailscale：状态读取失败' }
  } else {
    Write-Host 'Tailscale：未检测到'
  }
  $vbsPath = Join-Path (Get-StartupDir) 'PhoneFloat-Tailscale.vbs'
  if (Test-Path -LiteralPath $vbsPath) { Write-Host '开机自启：已安装' } else { Write-Host '开机自启：未安装' }
  exit 0
}

if ($Stop) {
  $runningPid = Get-RunningServerPid
  if (-not $runningPid) {
    if (Test-Path -LiteralPath $pidFile) { Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue }
    Write-Host 'PhoneFloat 当前未在运行。'
    exit 0
  }
  Stop-Process -Id $runningPid -Force -ErrorAction Stop
  for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Milliseconds 250
    $stillListening = Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
      Where-Object { $_.LocalPort -in @($ManagementPort, $DevicePort) }
    if (-not $stillListening) { break }
  }
  Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
  Write-Host "已停止 PhoneFloat 服务（PID $runningPid）。"
  Write-Host 'Tailscale Serve 配置保留，再次执行 npm run start:tailscale 即可恢复。'
  exit 0
}

if ($InstallAutostart) {
  $startup = Get-StartupDir
  New-Item -ItemType Directory -Path $startup -Force | Out-Null
  $scriptPath = Join-Path $PSScriptRoot 'start-tailscale-windows.ps1'
  $vbs = 'Set sh = CreateObject("WScript.Shell")' + "`r`n" +
    'sh.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ""' + $scriptPath + '""", 0, False' + "`r`n"
  $vbsPath = Join-Path $startup 'PhoneFloat-Tailscale.vbs'
  Set-Content -LiteralPath $vbsPath -Value $vbs -Encoding Unicode
  Write-Host "开机自启已安装：$vbsPath"
  Write-Host '下一次登录 Windows 后会自动在后台执行 start:tailscale 流程；可用 npm run autostart:uninstall 取消。'
  exit 0
}

if ($RemoveAutostart) {
  $vbsPath = Join-Path (Get-StartupDir) 'PhoneFloat-Tailscale.vbs'
  if (Test-Path -LiteralPath $vbsPath) {
    Remove-Item -LiteralPath $vbsPath -Force
    Write-Host '开机自启已移除。'
  } else {
    Write-Host '开机自启当前未安装。'
  }
  exit 0
}

New-Item -ItemType Directory -Path $DataDir -Force | Out-Null

$bundledNode = Join-Path $repo 'node.exe'
if (Test-Path -LiteralPath $bundledNode) {
  $node = $bundledNode
} else {
  $node = (Get-Command node -ErrorAction Stop).Source
}
if (-not $tailscale) { throw '未找到 Tailscale。请先安装 Windows 客户端并登录。' }
$nodeMajor = [int]((& $node -p process.versions.node).Split('.')[0])
if ($nodeMajor -lt 22) { throw '一键启动与验收脚本需要 Node 22 或更高版本。' }

# Windows CLI 退出后仍保持节点在线；不启用 Funnel，不改其它 Serve 端口。
& $tailscale set --unattended
$ts = (& $tailscale status --json | ConvertFrom-Json)
if ($ts.BackendState -ne 'Running') {
  # 开机自启时 Tailscale 服务可能还在启动，先等最多 10 秒再决定是否 up。
  for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Milliseconds 500
    $ts = (& $tailscale status --json | ConvertFrom-Json)
    if ($ts.BackendState -eq 'Running') { break }
  }
}
if ($ts.BackendState -ne 'Running') {
  Write-Host 'Tailscale 尚未连接；如出现官方授权链接，请在浏览器完成登录。'
  & $tailscale up
}
for ($i = 0; $i -lt 60; $i++) {
  Start-Sleep -Milliseconds 500
  $ts = (& $tailscale status --json | ConvertFrom-Json)
  if ($ts.BackendState -eq 'Running') { break }
}
if ($ts.BackendState -ne 'Running') { throw "Tailscale 尚未上线：$($ts.BackendState)" }
$dnsName = ([string]$ts.Self.DNSName).TrimEnd('.')
if (-not $dnsName.EndsWith('.ts.net')) { throw '未取得 ts.net MagicDNS 名称，请在 Tailscale 管理后台启用 MagicDNS 与 HTTPS Certificates。' }

$stdout = Join-Path $DataDir 'server.out.log'
$stderr = Join-Path $DataDir 'server.err.log'
$serverPid = Get-RunningServerPid

if (-not $serverPid) {
  foreach ($port in @($ManagementPort, $DevicePort)) {
    if (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) {
      throw "端口 $port 已被其它进程占用；请换 -ManagementPort / -DevicePort，或先停止旧实例。"
    }
  }
  # 通过 WMI 以独立进程启动：不继承当前终端的标准输出句柄，
  # 避免 npm / CI / 管道调用时因句柄未关闭而看起来“卡住”。
  $envPairs = @(
    'HOST=127.0.0.1',
    "PORT=$ManagementPort",
    'DEVICE_HOST=127.0.0.1',
    "DEVICE_PORT=$DevicePort",
    "DATA_DIR=$DataDir",
    'PAIR_CODE=',
    'PAIR_BROKER_HTTP=0',
    'RELAY_ENABLED=0',
    'TRUST_PROXY=0'
  )
  $setPart = ($envPairs | ForEach-Object { 'set "' + $_ + '"' }) -join ' && '
  $cmdLine = $setPart + ' && "' + $node + '" server.mjs >> "' + $stdout + '" 2>> "' + $stderr + '"'
  $created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
    CommandLine = 'cmd.exe /c ' + $cmdLine
    CurrentDirectory = $repo
  }
  if ($created.ReturnValue -ne 0) { throw "无法启动 PhoneFloat 服务进程（Win32_Process.Create 返回 $($created.ReturnValue)）。" }
  $serverPid = 0
  for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Milliseconds 250
    $child = Get-CimInstance Win32_Process -Filter "ParentProcessId=$($created.ProcessId)" -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -match 'server\.mjs' } | Select-Object -First 1
    if ($child) { $serverPid = [int]$child.ProcessId; break }
  }
  if (-not $serverPid) { $serverPid = [int]$created.ProcessId }
  Set-Content -LiteralPath $pidFile -Value $serverPid -Encoding ascii
}

$managementBase = "http://127.0.0.1:$ManagementPort"
$mgmtHealth = $null
$deviceHealth = $null
for ($i = 0; $i -lt 60; $i++) {
  try {
    $mgmtHealth = Invoke-RestMethod -UseBasicParsing -Uri "$managementBase/health" -TimeoutSec 2
    $deviceHealth = Invoke-RestMethod -UseBasicParsing -Uri "http://127.0.0.1:$DevicePort/health" -TimeoutSec 2
    if ($mgmtHealth.ok -and $deviceHealth.ok) { break }
  } catch { Start-Sleep -Milliseconds 500 }
}
if (-not ($mgmtHealth -and $deviceHealth -and $mgmtHealth.ok -and $deviceHealth.ok)) {
  throw "PhoneFloat 未能就绪，请查看 $stdout 与 $stderr"
}

& $tailscale serve --bg "--https=$ServePort" --yes "http://127.0.0.1:$DevicePort"
if ($LASTEXITCODE -ne 0) { throw 'Tailscale Serve 配置失败。' }
$suffix = if ($ServePort -eq 443) { '' } else { ":$ServePort" }
$tailscaleUrl = "https://$dnsName$suffix"

& $node (Join-Path $PSScriptRoot 'tailscale-verify.mjs') --url $tailscaleUrl `
  --management $managementBase --data-dir $DataDir --set-public-url
if ($LASTEXITCODE -ne 0) { throw '组网入口验收未全部通过；请勿继续配对，先查看上方错误。' }

Write-Host ''
Write-Host 'PhoneFloat Tailscale 快速方案已就绪：'
Write-Host "  电脑控制台：$managementBase"
Write-Host "  手机配对地址：$tailscaleUrl"
Write-Host "  PhoneFloat PID：$serverPid"
Write-Host '  可见范围：仅你的 Tailscale 组网（未启用 Funnel）'
Write-Host '手机端安装并连接同一账号的 Tailscale 后，在电脑控制台复制配对信息到 PhoneFloat App。'
Write-Host '常用命令：npm run status:tailscale ｜ npm run stop:tailscale ｜ npm run autostart:install'