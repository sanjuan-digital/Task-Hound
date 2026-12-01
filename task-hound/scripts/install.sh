#!/usr/bin/env bash
# Loads Task-Hound from this folder in every Claude Code session: adds it to CLAUDE_CODE_PLUGIN_DIRS in
# ~/.claude/settings.json, after a dated backup of that file. --undo puts the last backup back.
#
#   bash scripts/install.sh            # add Task-Hound
#   bash scripts/install.sh --watch    # also reload it when its code changes
#   bash scripts/install.sh --undo     # restore settings.json from the last backup
#
# Other plugin folders already in CLAUDE_CODE_PLUGIN_DIRS are kept (separated with ':' on Mac and Linux).
# Installed from a marketplace (/plugin install), Task-Hound needs none of this. Needs node or python3.
set -euo pipefail

watch=0
undo=0
settings="${HOME}/.claude/settings.json"
while [ $# -gt 0 ]; do
  case "$1" in
    --watch) watch=1 ;;
    --undo) undo=1 ;;
    --settings) shift; settings="$1" ;;
    *) echo "Unknown option: $1"; exit 1 ;;
  esac
  shift
done

# On Windows (Git Bash, MSYS, Cygwin) Claude Code separates plugin folders with ';' and paths carry a drive's ':',
# which this script's ':' split would break: install.ps1 is the Windows script.
case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*) echo "On Windows, run scripts/install.ps1 instead (powershell -ExecutionPolicy Bypass -File scripts\\install.ps1)."; exit 1 ;;
esac

plugin_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
settings_dir="$(dirname "$settings")"

if [ "$undo" = 1 ]; then
  last="$(ls -1 "$settings_dir"/settings.json.task-hound-*.bak 2>/dev/null | sort | tail -n 1 || true)"
  if [ -z "$last" ]; then echo "No Task-Hound backup in $settings_dir; nothing to undo."; exit 1; fi
  cp "$last" "$settings"
  echo "Restored $settings from $(basename "$last"). Start a new session (or reload the window) to apply."
  exit 0
fi

if [ ! -f "$plugin_dir/.claude-plugin/plugin.json" ]; then
  echo "No .claude-plugin/plugin.json in $plugin_dir; run this script from Task-Hound's scripts folder."
  exit 1
fi

mkdir -p "$settings_dir"
if [ -f "$settings" ]; then
  backup="$settings_dir/settings.json.task-hound-$(date +%Y%m%d-%H%M%S).bak"
  cp "$settings" "$backup"
  echo "Backed up settings to $backup"
fi

# The edit itself, in whichever of node or python3 is here: parse, add the folder once, keep everything else.
if command -v node >/dev/null 2>&1; then
  node - "$settings" "$plugin_dir" "$watch" <<'JS'
const fs = require('fs')
const [file, dir, watch] = process.argv.slice(2)
const raw = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
let settings
try { settings = raw.trim() === '' ? {} : JSON.parse(raw) } catch { console.log(`${file} is not valid JSON; fix it first. Nothing changed.`); process.exit(1) }
settings.env = settings.env || {}
const dirs = (settings.env.CLAUDE_CODE_PLUGIN_DIRS || '').split(':').filter(Boolean)
if (dirs.some(one => one.replace(/\/+$/, '') === dir.replace(/\/+$/, ''))) console.log(`CLAUDE_CODE_PLUGIN_DIRS already loads ${dir}.`)
else { dirs.push(dir); settings.env.CLAUDE_CODE_PLUGIN_DIRS = dirs.join(':'); console.log(`Added ${dir} to CLAUDE_CODE_PLUGIN_DIRS.`) }
if (watch === '1') { settings.env.CLAUDE_CODE_PLUGIN_DIR_WATCH = '1'; console.log('Set CLAUDE_CODE_PLUGIN_DIR_WATCH=1: Task-Hound reloads when its code changes.') }
fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n')
JS
elif command -v python3 >/dev/null 2>&1; then
  python3 - "$settings" "$plugin_dir" "$watch" <<'PY'
import json, os, sys
file, folder, watch = sys.argv[1:4]
raw = open(file, encoding='utf-8').read() if os.path.exists(file) else ''
try:
    settings = json.loads(raw) if raw.strip() else {}
except ValueError:
    print(f'{file} is not valid JSON; fix it first. Nothing changed.'); sys.exit(1)
env = settings.setdefault('env', {})
dirs = [one for one in env.get('CLAUDE_CODE_PLUGIN_DIRS', '').split(':') if one]
if any(one.rstrip('/') == folder.rstrip('/') for one in dirs):
    print(f'CLAUDE_CODE_PLUGIN_DIRS already loads {folder}.')
else:
    dirs.append(folder); env['CLAUDE_CODE_PLUGIN_DIRS'] = ':'.join(dirs); print(f'Added {folder} to CLAUDE_CODE_PLUGIN_DIRS.')
if watch == '1':
    env['CLAUDE_CODE_PLUGIN_DIR_WATCH'] = '1'; print('Set CLAUDE_CODE_PLUGIN_DIR_WATCH=1: Task-Hound reloads when its code changes.')
open(file, 'w', encoding='utf-8').write(json.dumps(settings, indent=2) + '\n')
PY
else
  echo "Needs node or python3 to edit $settings. Add this folder to CLAUDE_CODE_PLUGIN_DIRS by hand: $plugin_dir"
  exit 1
fi

echo "Wrote $settings. Start a new session (or reload the window) to load Task-Hound. Undo: bash scripts/install.sh --undo"
