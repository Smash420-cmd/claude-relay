'use strict'
// Shared by the unpacked CLI and the desktop process. Read on every lookup
// so a profile switch takes effect without restarting the app.
const fs = require('fs')
const os = require('os')
const path = require('path')
function configDirEnv(env, home = os.homedir()) {
  let pick = ''
  try { pick = fs.readFileSync(path.join(home, '.claude-account'), 'utf8').trim().toLowerCase() } catch { /* missing = a */ }
  return pick === 'b' ? { ...env, CLAUDE_CONFIG_DIR: path.join(home, '.claude-b') } : env
}
function claudeRoot() {
  return configDirEnv(process.env).CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')
}
module.exports = { configDirEnv, claudeRoot }
