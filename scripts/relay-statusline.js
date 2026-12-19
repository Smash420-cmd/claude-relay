#!/usr/bin/env node
'use strict'
// Relay statusLine bridge.
//
// Claude Code (v2.1.80+) pipes a JSON payload to the configured statusLine script's stdin after
// every turn — including a `rate_limits` field with the live 5-hour and 7-day windows. This script
// saves the latest limits in ~/.relay/usage.json and a separate usage.a.json or usage.b.json
// for each configuration directory. The status line works even when the cache is unavailable.
//
// Install — add to ~/.claude/settings.json:
//   { "statusLine": { "type": "command", "command": "node \"<abs path>/scripts/relay-statusline.js\"" } }
const fs = require('fs')
const path = require('path')
const os = require('os')

let input = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', d => { input += d })
process.stdin.on('end', () => {
  let data = {}
  try { data = JSON.parse(input) } catch {}
  const rl = data && data.rate_limits

  if (rl) {
    const config = path.win32.basename(path.win32.normalize(process.env.CLAUDE_CONFIG_DIR || ''))
    const slot = (process.platform === 'win32' ? config.toLowerCase() : config) === '.claude-b' ? 'b' : 'a'
    const reading = JSON.stringify({ capturedAt: Math.floor(Date.now() / 1000), slot, rate_limits: rl })
    const dir = path.join(os.homedir(), '.relay')
    try {
      fs.mkdirSync(dir, { recursive: true })
      saveReading(path.join(dir, 'usage.' + slot + '.json'), reading)
      saveReading(path.join(dir, 'usage.json'), reading)
    } catch {}
  }

  process.stdout.write(statusLine(data, rl))
})

function saveReading(file, reading) {
  const tmp = file + '.' + process.pid + '.tmp'
  try {
    fs.writeFileSync(tmp, reading)
    fs.renameSync(tmp, file)
  } catch {
    try { fs.unlinkSync(tmp) } catch {}
  }
}

// keep the status line useful — show both windows; fall back gracefully on older Claude Code
function statusLine(data, rl) {
  const parts = []
  if (rl) {
    const p = w => (w && w.used_percentage != null) ? Math.round(w.used_percentage) + '%' : '—'
    parts.push((rl.five_hour ? `5h ${p(rl.five_hour)} · ` : '') + `7d ${p(rl.seven_day)}`) // 5h omitted when the plan has no 5h window
  }
  const model = data && data.model && (data.model.display_name || data.model.id)
  if (model) parts.push(model)
  return parts.join('  ·  ')
}
