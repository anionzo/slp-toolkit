<#
  slp.ps1 of an SLP hub (Supervision): a thin wrapper, the real CLI lives in the toolkit.
  Copy this file to the root of the hub. No absolute paths:
    - SLP_HOME = the folder of this file (the hub), for this call only; set SLP_HOME_FIXED=1 to keep an SLP_HOME you set yourself.
    - The toolkit is looked up in: $env:SLP_TOOLKIT, <hub>\toolkit (git submodule), <hub>\..\slp-toolkit.
  Update the toolkit: git submodule update --remote toolkit
#>
$roots = @($env:SLP_TOOLKIT, (Join-Path $PSScriptRoot 'toolkit'), (Join-Path (Split-Path $PSScriptRoot -Parent) 'slp-toolkit')) | Where-Object { $_ }
$tk = $roots | ForEach-Object { Join-Path $_ 'slp.ps1' } | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $tk) { throw "SLP toolkit not found. Run 'git submodule update --init toolkit' in $PSScriptRoot, or set SLP_TOOLKIT." }
# SLP_HOME only for this call: the caller's shell keeps its own value (several hubs on one machine).
$prevHome = $env:SLP_HOME
if (-not $env:SLP_HOME_FIXED) { $env:SLP_HOME = $PSScriptRoot }
try { & $tk @args } finally { $env:SLP_HOME = $prevHome }
