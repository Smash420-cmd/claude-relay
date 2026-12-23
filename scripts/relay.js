#!/usr/bin/env node
'use strict'
// relay CLI — enqueue/list/cancel tasks from anywhere (Claude, scripts, the bench loop).
// Self-contained: writes the same store the app reads, so the app's watcher shows changes live.
//
//   node scripts/relay.js schedule --prompt "..." --model <id> --effort <low|medium|high> [--mode fresh|resume-full]
//        [--resume <id|current>] [--at next-reset|+30m|+2h|<ISO>] [--every 30m|4h|1d|1w] [--cwd <path>] [--title "..."]
//        [--chrome]
//   node scripts/relay.js list
//   node scripts/relay.js cancel <id>
const fs = require('fs')
const os = require('os')
const path = require('path')

// ── locations (replicate Electron's userData convention so we hit the same store) ──
function userDataDir() {
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'relay')
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'relay')
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'relay')
}
const STORE = path.join(userDataDir(), 'relay-data.json')
const USAGE = path.join(os.homedir(), '.relay', 'usage.json')
const { claudeRoot } = require('./claude-root')

// ── store ──
// Corruption never silently becomes an empty store (a follow-up save would wipe
// every task for good) — quarantine the bad file, recover from .bak. Mirrors src/store.js.
function loadStore() {
  try { const d = JSON.parse(fs.readFileSync(STORE, 'utf8')); d.tasks = d.tasks || []; d.settings = d.settings || {}; return d }
  catch (e) {
    if (fs.existsSync(STORE)) {
      try { fs.copyFileSync(STORE, `${STORE}.corrupt-${Date.now()}`) } catch {}
      console.error('warning: relay-data.json unreadable — quarantined a copy:', e.message)
      try {
        const b = JSON.parse(fs.readFileSync(STORE + '.bak', 'utf8'))
        b.tasks = b.tasks || []; b.settings = b.settings || {}
        console.error('recovered from .bak — ' + b.tasks.length + ' tasks')
        return b
      } catch {}
    }
    return { tasks: [], settings: {} }
  }
}
function saveStore(db) {
  fs.mkdirSync(path.dirname(STORE), { recursive: true })
  try { if (fs.existsSync(STORE)) fs.copyFileSync(STORE, STORE + '.bak') } catch {}
  // fsync before the rename: after a power cut the rename can land before the data (empty store)
  const tmp = STORE + '.tmp', fd = fs.openSync(tmp, 'w')
  try { fs.writeFileSync(fd, JSON.stringify(db, null, 2)); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  fs.renameSync(tmp, STORE)
}
// Mutation lock shared with the app (src/store.js withLock) — prevents a CLI load→save pair from
// erasing a task the app wrote in between (and vice versa). Same lock path, same 5s stale-break.
function withLock(fn) {
  const lock = STORE + '.lock'
  fs.mkdirSync(path.dirname(STORE), { recursive: true }) // first run: the store dir may not exist yet
  for (let i = 0; i < 50; i++) {
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: 'wx' })
      try { return fn() } finally { try { fs.unlinkSync(lock) } catch {} }
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 5000) { fs.unlinkSync(lock); continue } } catch {}
      const end = Date.now() + 20
      while (Date.now() < end) { /* wait */ }
    }
  }
  throw new Error('Queue busy. Retry with the same request key.')
}

// ── helpers ──
function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8) }

function currentSessionId() {
  try {
    const CLAUDE_SESSIONS = path.join(claudeRoot(),'sessions')
    let best = null
    for (const f of fs.readdirSync(CLAUDE_SESSIONS)) {
      if (!f.endsWith('.json')) continue
      try { const o = JSON.parse(fs.readFileSync(path.join(CLAUDE_SESSIONS, f), 'utf8')); if (o.sessionId && (!best || (o.updatedAt || 0) > (best.updatedAt || 0))) best = o } catch {}
    }
    return best && best.sessionId
  } catch { return null }
}
function findSessionCwd(id) {
  try {
    const CLAUDE_PROJECTS = path.join(claudeRoot(),'projects')
    for (const p of fs.readdirSync(CLAUDE_PROJECTS, { withFileTypes: true })) {
      if (!p.isDirectory()) continue
      const fp = path.join(CLAUDE_PROJECTS, p.name, id + '.jsonl')
      if (!fs.existsSync(fp)) continue
      // Head only — cwd is in the opening records, and readFileSync on a >512MB transcript throws
      // (V8 max string length), which used to silently strand a --resume task with no cwd.
      let head = ''
      try {
        const fd = fs.openSync(fp, 'r'), buf = Buffer.alloc(65536)
        const n = fs.readSync(fd, buf, 0, buf.length, 0); fs.closeSync(fd)
        head = buf.slice(0, n).toString('utf8')
      } catch { continue }
      for (const line of head.split('\n')) {
        if (line.indexOf('"cwd"') === -1) continue
        try { const o = JSON.parse(line); if (o.cwd) return o.cwd } catch {}
      }
    }
  } catch {}
  return null
}
function nextSessionReset(sessionStartTime) {
  const [h, m] = String(sessionStartTime || '02:00').split(':').map(n => parseInt(n, 10) || 0)
  const d = new Date(); d.setHours((h + 5) % 24, m, 0, 0); if (d <= new Date()) d.setDate(d.getDate() + 1); return d
}
// resolve --at into an ISO string
function resolveAt(at, settings) {
  if (!at || at === 'next-reset') {
    // prefer the real 5h reset from the statusLine bridge; else the configured daily reset
    try {
      const u = JSON.parse(fs.readFileSync(USAGE, 'utf8'))
      const r = u.rate_limits && u.rate_limits.five_hour && u.rate_limits.five_hour.resets_at
      if (r && r * 1000 > Date.now()) return new Date(r * 1000).toISOString()
    } catch {}
    return nextSessionReset(settings.sessionStartTime).toISOString()
  }
  const rel = String(at).match(/^\+(\d+)\s*(m|h|d)$/i)
  if (rel) {
    const n = parseInt(rel[1], 10), unit = rel[2].toLowerCase()
    const ms = unit === 'm' ? 60e3 : unit === 'h' ? 3600e3 : 86400e3
    return new Date(Math.round((Date.now() + n * ms) / 60000) * 60000).toISOString()
  }
  const d = new Date(at)
  if (isNaN(d)) throw new Error(`--at: can't parse "${at}" (use next-reset, +30m, +2h, or an ISO datetime)`)
  return new Date(Math.round(d.getTime() / 60000) * 60000).toISOString()
}

// ── arg parse ──
function parseFlags(argv) {
  const f = {}; const pos = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) {
      const eq = a.indexOf('=')
      if (eq >= 0) f[a.slice(2, eq)] = a.slice(eq + 1)
      else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) f[a.slice(2)] = argv[++i]
      else f[a.slice(2)] = true
    } else pos.push(a)
  }
  return { f, pos }
}

// ── commands ──
function minutesArg(v) {
  if (!/^\d{1,3}$/.test(String(v)) || +v < 1 || +v > 720) throw new Error('A time limit is 1 to 720 minutes')
  return +v
}
function cmdSchedule(f) {
  if (!f.prompt) { console.error('error: --prompt is required'); process.exit(1) }
  if (f.recovery != null && !['agent','inherit'].includes(f.recovery)) throw new Error('Use --recovery agent or inherit')
  const maxMinutes = f['max-minutes'] == null ? null : minutesArg(f['max-minutes'])
  if (f.key != null && (typeof f.key !== 'string' || !/^[\w.:-]{1,120}$/.test(f.key))) throw new Error('Use a short unique --key (letters, digits, _, ., : or -)')
  const codex = /^(gpt-|codex-|o\d)/i.test(f.model || '')
  if (codex && (f.resume === 'current' || f.session === 'current')) throw new Error('Use an explicit Codex session ID')
  const db = loadStore()
  let mode = f.mode || (f.resume ? 'resume-full' : 'fresh')
  let sessionId = null
  if (mode !== 'fresh') {
    sessionId = (f.resume === 'current' || f.session === 'current') ? currentSessionId() : (f.resume && f.resume !== true ? f.resume : f.session)
    if (!sessionId) { console.error('error: resume mode needs --resume <id|current>'); process.exit(1) }
  }
  let cwd = f.cwd || ''
  if (!codex && mode !== 'fresh' && !cwd && sessionId) cwd = findSessionCwd(sessionId) || ''
  // --every "30m|4h|1d|1w" makes the task recurring; --at sets the first run (default: one interval from now)
  let repeat = null
  if (f.every) {
    const m = String(f.every).match(/^(\d+)\s*(m|h|d|w)$/i)
    if (!m || Number(m[1]) < 1) throw new Error('--every: use a positive interval such as 30m, 4h or 1d')
    const units = { m: 'minutes', h: 'hours', d: 'days', w: 'weeks' }
    repeat = { n: parseInt(m[1], 10), unit: units[m[2].toLowerCase()] }
  }
  if (f['max-late'] != null) {
    if (!repeat || !/^\d{1,6}$/.test(f['max-late'])) throw new Error('--max-late needs --every and minutes from 0 to 999999')
    repeat.maxLateMinutes = Number(f['max-late'])
  }
  const at = (repeat && !f.at)
    ? new Date(Date.now() + repeat.n * { minutes: 60e3, hours: 3600e3, days: 86400e3, weeks: 604800e3 }[repeat.unit]).toISOString()
    : resolveAt(f.at, db.settings)
  // --session-policy keep|ephemeral|rolling:Nd — session hygiene (src/session-hygiene.js).
  // Defaults: one-offs ephemeral; repeats roll at ~4× their cadence (daily→weekly session,
  // weekly→monthly session) so every run isn't a fresh session but context never grows unbounded.
  const intervalDays = repeat ? repeat.n * { minutes: 1 / 1440, hours: 1 / 24, days: 1, weeks: 7 }[repeat.unit] : 0
  let sessionPolicy = typeof f['session-policy'] === 'string' ? f['session-policy']
    : (repeat ? (intervalDays >= 7 ? 'rolling:28d' : 'rolling:7d') : 'ephemeral')
  if (!/^(keep|ephemeral|rolling:\d+d)$/.test(sessionPolicy)) {
    console.error('error: --session-policy: use keep, ephemeral, or rolling:<n>d (e.g. rolling:7d)')
    process.exit(1)
  }
  if (mode !== 'fresh') sessionPolicy = 'keep' // resuming an existing conversation — never delete it
  // Model + effort must be explicit: an unpinned task inherits the CLI's
  // interactive default, which changes without warning and can burn the 5hr
  // allowance on a premium model.
  if (typeof f.model !== 'string' || !f.model) {
    console.error('error: --model is required (e.g. --model claude-sonnet-5-5). No default — state it.')
    process.exit(1)
  }
  const haiku = /haiku/i.test(f.model) // Haiku has no effort levels — the Claude CLI errors on --effort
  if (haiku && f.effort) {
    console.error('error: --effort is not supported on Haiku — omit it.')
    process.exit(1)
  }
  if (!haiku && (typeof f.effort !== 'string' || !f.effort)) {
    console.error('error: --effort is required. See relay models for supported levels.')
    process.exit(1)
  }
  const { effortPolicy, EFFORT_ORDER } = require('./effort')
  if (f.effort === 'persistent' && !require('./models').getModels().some(m=>m.id===f.model && m.effort?.includes('persistent'))) {
    throw new Error('Persistent effort is unavailable for this model. Check relay models.')
  }
  const cap = effortPolicy(f.model)
  if (cap && EFFORT_ORDER.indexOf(f.effort) > EFFORT_ORDER.indexOf(cap.max)) {
    console.error(`error: ${f.model} is capped at --effort ${cap.max} — Opus and Fable never run above high.`)
    process.exit(1)
  }
  const task = {
    id: uid(),
    title: f.title || String(f.prompt).slice(0, 60),
    prompt: String(f.prompt),
    mode,
    sessionId: sessionId || null,
    projectPath: cwd,
    model: f.model,
    effort: f.effort || null,
    // Browser access is opt-in per task (executor turns this into --chrome). Same box the
    // app's task modal ticks — without it a headless run gets no Claude-in-Chrome tools.
    chrome: f.chrome === true || f.chrome === 'true',
    // Per-task opt-out of the Claude <-> Codex limit fallback (e.g. tests that must run on Claude).
    noFallback: f['no-fallback'] === true || f['no-fallback'] === 'true',
    recovery: f.recovery || 'inherit',
    ...(maxMinutes ? { maxMinutes } : {}),
    sessionPolicy,
    schedule: repeat ? { kind: 'repeat', ...repeat, at } : { kind: 'once', at },
    status: 'scheduled',
    createdAt: new Date().toISOString(),
  }
  // A stable key identifies one submission, including after completion. Hash the
  // request, not the resolved clock (a retry of +5m will have a different date).
  if (f.key) {
    task.requestKey = f.key
    const options = Object.keys(f).sort().filter(k => k !== 'json').map(k => [k,f[k]])
    task.requestDigest = require('crypto').createHash('sha256').update(JSON.stringify(options)).digest('hex')
  }
  const existing = withLock(() => {
    const fresh = loadStore()
    const prior = f.key && fresh.tasks.find(t => t.requestKey === f.key)
    if (prior) {
      if (prior.requestDigest !== task.requestDigest) throw new Error('Request key already used for different options')
      return prior
    }
    fresh.tasks.unshift(task)
    saveStore(fresh)
  })
  if (f.json) return console.log(JSON.stringify({ ...receipt(existing || task), duplicate:!!existing }))
  if (existing) return console.log('Already submitted (id ' + existing.id + ', ' + existing.status + ')')
  console.log(`✓ scheduled "${task.title}"`)
  console.log(`  ${task.mode}${sessionId ? ' · session ' + sessionId.slice(0, 8) : ''}${cwd ? ' · cwd ' + cwd : ''} · sessions: ${sessionPolicy}${task.chrome ? ' · browser: on' : ''}`)
  console.log(`  ${repeat ? `repeats every ${repeat.n} ${repeat.unit} — first ` : 'fires '}${new Date(at).toLocaleString()}  (id ${task.id})`)
}
// Titles may be derived from prompts. Keep the machine view metadata-only.
function receipt(t) {
  return { id:t.id, status:t.status, model:t.model || null, at:t.schedule?.at || null,
    lastRunAt:t.lastRunAt || null, lastOutcome:t.lastOutcome || null,
    resumeOf:t.resumeOf || null, recovery:t.recovery || 'inherit', maxMinutes:t.maxMinutes || 45 }
}
function cmdList(f) {
  const db = loadStore()
  if (f.json) return console.log(JSON.stringify(db.tasks.map(receipt)))
  if (!db.tasks.length) return console.log('(no tasks)')
  for (const t of db.tasks) console.log(`${(t.status || '').padEnd(10)} ${t.id}  ${t.title}  →  ${t.schedule && t.schedule.at ? new Date(t.schedule.at).toLocaleString() : '-'}`)
}
function cmdCancel(id) {
  if (!id) { console.error('error: cancel needs a task id'); process.exit(1) }
  const found = withLock(() => {
    const db = loadStore()
    const t = db.tasks.find(x => x.id === id)
    if (!t) return false
    t.status = 'cancelled'; saveStore(db); return true
  })
  if (!found) { console.error('no task ' + id); process.exit(1) }
  console.log('✓ cancelled ' + id)
}
// Pause and resume (feedback 26 Oct: cancel was the only off switch, so a stand-down lost the task). The scheduler
// fires only status 'scheduled', so 'paused' just sits; resume puts it back. A repeat whose slot passed while paused
// moves to its next slot (no catch-up run); a one-off keeps its time. Only a scheduled task pauses, so a running
// or finished one is never rewritten.
// nextRepeat is src/scheduler.js's, kept in step by hand: this CLI runs from app.asar.unpacked and cannot load src/
// (test/run.js checks the two agree).
function nextRepeat(s, from = new Date()) {
  const n = Math.max(1, parseInt(s.n, 10) || 1)
  const d = new Date(s.at)
  if (isNaN(d)) return new Date(from.getTime() + 60000)
  if (s.unit === 'days' || s.unit === 'weeks') {
    const step = s.unit === 'weeks' ? n * 7 : n
    while (d <= from) d.setDate(d.getDate() + step)
  } else {
    const step = (s.unit === 'hours' ? 3600e3 : 60e3) * n
    if (d <= from) d.setTime(d.getTime() + step * (Math.floor((from - d) / step) + 1))
  }
  return d
}
function setPaused(task, paused, now = new Date()) {
  if (paused) {
    if (task.status !== 'scheduled') return `only a scheduled task pauses (this one is ${task.status})`
    task.status = 'paused'
    return null
  }
  if (task.status !== 'paused') return `not paused (it is ${task.status})`
  const s = task.schedule
  if (s && s.kind === 'repeat' && new Date(s.at) <= now) task.schedule = { ...s, at: nextRepeat(s, now).toISOString() }
  task.status = 'scheduled'
  return null
}
function cmdPause(id, paused) {
  if (!id) { console.error(`error: ${paused ? 'pause' : 'resume'} needs a task id`); process.exit(1) }
  const r = withLock(() => {
    const db = loadStore()
    const t = db.tasks.find(x => x.id === id)
    if (!t) return { err: 'no task ' + id }
    const err = setPaused(t, paused)
    if (err) return { err }
    saveStore(db); return { t }
  })
  if (r.err) { console.error(r.err); process.exit(1) }
  console.log(paused ? `✓ paused ${id} (${r.t.title})` : `✓ resumed ${id} (${r.t.title}) → ${new Date(r.t.schedule.at).toLocaleString()}`)
}
// Move a task's next fire time. Repeat tasks keep kind/n/unit — only `at` moves, and since
// scheduler.nextRepeat() steps forward from `at`, the new wall-clock time becomes the standing slot.
function cmdRetime(id, f) {
  if (!id || !f.at) { console.error('error: retime needs a task id and --at'); process.exit(1) }
  const at = resolveAt(f.at, loadStore().settings)
  const t = withLock(() => {
    const db = loadStore()
    const task = db.tasks.find(x => x.id === id)
    if (!task) return null
    task.schedule = { ...(task.schedule || { kind: 'once' }), at }
    saveStore(db); return task
  })
  if (!t) { console.error('no task ' + id); process.exit(1) }
  console.log(`✓ ${t.title} → ${new Date(at).toLocaleString()}`)
}
function cmdLog(taskId) {
  if (!taskId) { console.error('error: log needs a task id'); process.exit(1) }
  const logsDir = path.join(userDataDir(), 'logs')
  let files
  try { files = fs.readdirSync(logsDir) } catch { console.error('no logs dir found'); process.exit(1) }
  const matches = files.filter(f => f.startsWith(taskId + '-') && f.endsWith('.log')).sort().reverse()
  if (!matches.length) { console.error('no log found for task ' + taskId); process.exit(1) }
  console.log(fs.readFileSync(path.join(logsDir, matches[0]), 'utf8'))
}
function cmdRestart() {
  const signalDir = path.join(os.homedir(), '.relay')
  const signalPath = path.join(signalDir, 'restart.signal')
  fs.mkdirSync(signalDir, { recursive: true })
  fs.writeFileSync(signalPath, new Date().toISOString())
  console.log('✓ restart signal sent — Relay will relaunch in a moment')
}

// Run a task once, now, and leave its own slot alone (triage 26 Nov item 6, rows 2329 2334: retime moved a daily
// job's standing slot, so every rerun had to be put back by hand). A one-off copy of the task's definition fires now;
// the original, repeat or not, is not touched. A fresh copy is ephemeral, so it never joins a repeat's rolling session.
function runNowCopy(task, now = new Date()) {
  const { title, prompt, mode, sessionId, projectPath, model, effort, chrome, noFallback, sessionPolicy } = task
  return {
    id: uid(), title: `${title} (run now)`, prompt, mode, sessionId: mode === 'fresh' ? null : sessionId, projectPath, model, effort,
    chrome, noFallback, recovery: task.recovery || 'inherit', ...(task.maxMinutes ? { maxMinutes: task.maxMinutes } : {}), sessionPolicy: mode === 'fresh' ? 'ephemeral' : sessionPolicy,
    schedule: { kind: 'once', at: now.toISOString() }, status: 'scheduled', createdAt: now.toISOString(),
  }
}
// How long one run of a task may take. Waiting in a queue is not counted (RELAY_WAIT_FILE, src/executor.js).
function cmdLimit(id, minutes) {
  if (!id || minutes == null) { console.error('error: limit needs a task id and minutes (1 to 720)'); process.exit(1) }
  const n = minutesArg(minutes)
  const title = withLock(() => {
    const db = loadStore()
    const t = db.tasks.find(x => x.id === id)
    if (!t) return null
    t.maxMinutes = n
    saveStore(db)
    return t.title
  })
  if (!title) { console.error('error: no task ' + id); process.exit(1) }
  console.log(`✓ "${title}" may run ${n} min`)
}
function cmdRun(id) {
  if (!id) { console.error('error: run needs a task id'); process.exit(1) }
  const copy = withLock(() => {
    const db = loadStore()
    const t = db.tasks.find(x => x.id === id)
    if (!t) return null
    const c = runNowCopy(t)
    db.tasks.unshift(c); saveStore(db); return c
  })
  if (!copy) { console.error('no task ' + id); process.exit(1) }
  console.log(`✓ ${copy.title} fires now (id ${copy.id}); ${id} keeps its slot`)
}

module.exports = { nextRepeat, setPaused, runNowCopy }
if (require.main !== module) return
const { f, pos } = parseFlags(process.argv.slice(2))
const cmd = pos[0]
try {
  if (cmd === 'schedule') cmdSchedule(f)
  else if (cmd === 'models') {
    const models = require('./models').getModels().filter(m=>m.id)
    if (f.json) console.log(JSON.stringify(models))
    else for (const m of models) console.log(m.id, '·', m.effort?.join(', ') || 'omit --effort')
  }
  else if (cmd === 'list') cmdList(f)
  else if (cmd === 'cancel') cmdCancel(pos[1])
  else if (cmd === 'pause') cmdPause(pos[1], true)
  else if (cmd === 'resume') cmdPause(pos[1], false)
  else if (cmd === 'retime') cmdRetime(pos[1], f)
  else if (cmd === 'run') cmdRun(pos[1])
  else if (cmd === 'limit') cmdLimit(pos[1], pos[2])
  else if (cmd === 'restart') cmdRestart()
  else if (cmd === 'log') cmdLog(pos[1])
  else {
    console.log('relay — usage:')
    console.log('  models [--json]      — list model IDs and supported effort levels')
    console.log('  schedule --prompt "..." --model <claude-sonnet-5-5|claude-opus-5-5|gpt-6-luna|...> --effort <low|medium|high|xhigh|max|ultra|persistent (see relay models) — omit for Haiku> [--mode fresh|resume-full] [--resume <id|current>] [--at next-reset|+30m|<ISO>] [--every 30m|4h|1d|1w] [--cwd <path>] [--title "..."] [--chrome] [--no-fallback]')
  console.log('    --chrome           — give the run Claude-in-Chrome browser tools (off by default)')
  console.log('    --no-fallback      — on a usage limit, wait for the reset instead of retrying on the other provider')
    console.log('    --max-late <min>   — skip late repeats, 0 keeps catch-up enabled')
    console.log('    --max-minutes <n>  — stop a run after n minutes (default 45, at most 720); time in a queue is not counted')
    console.log('    --recovery agent   — no automatic retries, fallback or continuation for this job')
    console.log('    --key <unique-id>  — reuse the same task on an identical submission while retained')
    console.log('    --json             — print a machine-readable receipt')
    console.log('  list [--json]')
    console.log('  cancel <id>')
    console.log('  limit <id> <minutes> — change how long one run of a task may take')
    console.log('  pause <id>           — stop a scheduled task firing, keeping it (resume <id> puts it back)')
    console.log('  resume <id>          — a repeat whose slot passed while paused moves to its next slot')
    console.log('  retime <id> --at <ISO|+30m|next-reset>  — move a task\'s next fire (repeats keep their interval)')
    console.log('  run <id>             — run a task once now, as a one-off copy; its own slot stays where it is')
    console.log('  log <task-id>        — print the task log (last line: # session: <uuid> for --resume)')
    console.log('  restart              — signal the running Relay tray app to relaunch')
  }
} catch (e) { console.error('error:', e.message); process.exit(1) }
