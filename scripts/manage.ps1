# Windows 原生入口；引导工具无需通过 Bash 执行。
$ErrorActionPreference = 'Stop'
$workspaceRoot = Split-Path -Parent $PSScriptRoot
if ($args.Count -eq 0 -or $args[0] -in @('help', '--help', '-h')) {
  Write-Output '用法：.\scripts\manage.ps1 launcher <serve|validate|plan|preflight|reuse|help> [参数]'
  Write-Output '其他仓库管理命令继续使用 scripts/manage.sh。'
  exit 0
}
if ($args[0] -ne 'launcher') { throw "Windows 入口尚不支持命令：$($args[0])" }
$nodeCommand = Get-Command node -ErrorAction Stop
$launcherArguments = @($args | Select-Object -Skip 1)
& $nodeCommand.Source (Join-Path $workspaceRoot 'packages/launcher-bootstrap/src/cli.mjs') @launcherArguments
exit $LASTEXITCODE
