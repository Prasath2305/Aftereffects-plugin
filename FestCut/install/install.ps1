# FestCut developer install for After Effects (Windows).
# 1) Lets After Effects load unsigned panels (PlayerDebugMode) for CEP 9-12.
# 2) Copies the FestCut folder into the user's CEP extensions folder.
# 3) Connects AI tools (Claude Code / Antigravity / Claude Desktop) through MCP, if Node.js is installed.
# Run from install.bat (double-click). No admin rights needed.

$ErrorActionPreference = 'Stop'
$src  = Split-Path -Parent $PSScriptRoot
$dest = Join-Path $env:APPDATA 'Adobe\CEP\extensions\FestCut'

foreach ($v in 9..12) {
  $key = "HKCU:\Software\Adobe\CSXS.$v"
  if (-not (Test-Path $key)) { New-Item -Path $key -Force | Out-Null }
  Set-ItemProperty -Path $key -Name 'PlayerDebugMode' -Value '1' -Type String
}
Write-Host 'Enabled unsigned extensions (PlayerDebugMode=1 for CSXS 9-12).'

if (Test-Path $dest) { Remove-Item $dest -Recurse -Force -Confirm:$false }
New-Item -ItemType Directory -Force -Path $dest | Out-Null
foreach ($item in 'CSXS', 'css', 'js', 'jsx', 'mcp', 'index.html', '.debug') {
  Copy-Item -Path (Join-Path $src $item) -Destination $dest -Recurse -Force
}
Write-Host "Installed to $dest"

$register = Join-Path $dest 'mcp\register.js'
$node = Get-Command node -ErrorAction SilentlyContinue
Write-Host ''
if ($node) {
  Write-Host 'Registering the FestCut MCP server with your AI tools:'
  & $node.Source $register
} else {
  Write-Host 'Node.js not found: skipped connecting AI tools. Install Node.js, then run:'
  Write-Host "  node `"$register`""
}
Write-Host ''
Write-Host 'Now restart After Effects and open:  Window > Extensions > FestCut'
