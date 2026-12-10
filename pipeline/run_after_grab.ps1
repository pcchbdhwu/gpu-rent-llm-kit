#requires -version 5.1
[CmdletBinding()]
param(
  [Parameter(Mandatory=$true)] [string]$Config,
  [Parameter(Mandatory=$true)] [string]$InputFile,
  [switch]$Preflight,
  [switch]$AutoPoweroff
)
$ErrorActionPreference = 'Stop'
$pipelineArgs = @('--config', $Config, '--input', $InputFile)
if ($Preflight) { $pipelineArgs += '--preflight' }
if ($AutoPoweroff) { $pipelineArgs += '--auto-poweroff' }
& python -B (Join-Path $PSScriptRoot 'autodl_post_grab_pipeline.py') @pipelineArgs
exit $LASTEXITCODE
