$ErrorActionPreference = "Stop"

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if ($nodeCmd) {
  & $nodeCmd.Source (Join-Path $PSScriptRoot "install.mjs") @args
  exit $LASTEXITCODE
}

$dshNode = Join-Path $env:LOCALAPPDATA "Programs\DeepSeek Harness\resources\runtime\bin\node.cmd"
if (Test-Path $dshNode) {
  & $dshNode (Join-Path $PSScriptRoot "install.mjs") @args
  exit $LASTEXITCODE
}

Write-Error "未找到 Node.js 运行时，请先安装 Node.js 20+ 或 DeepSeek Harness 桌面版。"
exit 1
