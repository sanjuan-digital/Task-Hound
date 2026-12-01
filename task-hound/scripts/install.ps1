<#
.SYNOPSIS
  Loads Task-Hound from this folder in every Claude Code session: adds it to CLAUDE_CODE_PLUGIN_DIRS in
  ~/.claude/settings.json, after a dated backup of that file. -Undo puts the last backup back.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\install.ps1          # add Task-Hound
  powershell -ExecutionPolicy Bypass -File scripts\install.ps1 -Watch   # also reload it when its code changes
  powershell -ExecutionPolicy Bypass -File scripts\install.ps1 -Undo    # restore settings.json from the last backup

.NOTES
  Other plugin folders already in CLAUDE_CODE_PLUGIN_DIRS are kept (Windows separates them with ';').
  Installed from a marketplace (/plugin install), Task-Hound needs none of this.
#>
param(
  [switch]$Watch,
  [switch]$Undo,
  [string]$SettingsPath = (Join-Path $HOME '.claude\settings.json')
)

$ErrorActionPreference = 'Stop'
$pluginDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$settingsDir = Split-Path $SettingsPath -Parent
$backupPattern = 'settings.json.task-hound-*.bak'

if ($Undo) {
  $last = Get-ChildItem -Path $settingsDir -Filter $backupPattern -ErrorAction SilentlyContinue | Sort-Object Name | Select-Object -Last 1
  if ($null -eq $last) { Write-Output "No Task-Hound backup in $settingsDir; nothing to undo."; exit 1 }
  Copy-Item -LiteralPath $last.FullName -Destination $SettingsPath -Force
  Write-Output "Restored $SettingsPath from $($last.Name). Reload the window (or start a new session) to apply."
  exit 0
}

if (-not (Test-Path -LiteralPath (Join-Path $pluginDir '.claude-plugin\plugin.json'))) {
  Write-Output "No .claude-plugin\plugin.json in $pluginDir; run this script from Task-Hound's scripts folder."
  exit 1
}

New-Item -ItemType Directory -Force -Path $settingsDir | Out-Null
$raw = if (Test-Path -LiteralPath $SettingsPath) { [IO.File]::ReadAllText($SettingsPath) } else { '' }
if ($raw.Trim() -eq '') { $raw = '{}' }
try { $settings = $raw | ConvertFrom-Json } catch { Write-Output "$SettingsPath is not valid JSON; fix it first. Nothing changed."; exit 1 }

if (Test-Path -LiteralPath $SettingsPath) {
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $backup = Join-Path $settingsDir "settings.json.task-hound-$stamp.bak"
  Copy-Item -LiteralPath $SettingsPath -Destination $backup
  Write-Output "Backed up settings to $backup"
}

if ($null -eq $settings.env) { $settings | Add-Member -NotePropertyName env -NotePropertyValue ([pscustomobject]@{}) }
$dirs = @()
if ($null -ne $settings.env.CLAUDE_CODE_PLUGIN_DIRS) {
  # Every folder already listed is kept as it is.
  $dirs = @($settings.env.CLAUDE_CODE_PLUGIN_DIRS -split ';' | Where-Object { $_.Trim() -ne '' })
}
$already = $dirs | Where-Object { $_.TrimEnd('\') -ieq $pluginDir.TrimEnd('\') }
if ($already) {
  Write-Output "CLAUDE_CODE_PLUGIN_DIRS already loads $pluginDir."
} else {
  $dirs += $pluginDir
  $settings.env | Add-Member -NotePropertyName CLAUDE_CODE_PLUGIN_DIRS -NotePropertyValue ($dirs -join ';') -Force
  Write-Output "Added $pluginDir to CLAUDE_CODE_PLUGIN_DIRS."
}
if ($Watch) {
  $settings.env | Add-Member -NotePropertyName CLAUDE_CODE_PLUGIN_DIR_WATCH -NotePropertyValue '1' -Force
  Write-Output 'Set CLAUDE_CODE_PLUGIN_DIR_WATCH=1: Task-Hound reloads when its code changes, in VS Code too.'
}

# UTF-8 without a BOM, which Claude Code reads.
$json = $settings | ConvertTo-Json -Depth 100
[IO.File]::WriteAllText($SettingsPath, $json + [Environment]::NewLine, (New-Object System.Text.UTF8Encoding $false))
Write-Output "Wrote $SettingsPath. Reload the window (or start a new session) to load Task-Hound. Undo: scripts\install.ps1 -Undo"
