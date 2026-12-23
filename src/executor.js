'use strict'
// Runs a task by spawning the Claude Code CLI as a subprocess and capturing its output to a log.
const { spawn, execFile } = require('child_process')
const { randomUUID } = require('crypto')
const fs = require('fs')
const path = require('path')
const os = require('os')
const { logsDir } = require('./paths')
const { configDirEnv, claudeRoot } = require('../scripts/claude-root')

// Fallback only: find the Claude session a task created by scanning ~/.claude/projects/ for the
// most-recently-modified .jsonl newer than taskStartMs. Heuristic — can pick the WRONG conversation
// if another session is active at the same time. Used only if an assigned --session-id wasn't honoured.
function findResultSession(taskStartMs) {
  const root = path.join(claudeRoot(), 'projects')
  let best = null
  try {
    for (const proj of fs.readdirSync(root, { withFileTypes: true })) {
      if (!proj.isDirectory()) continue
      const dir = path.join(root, proj.name)
      try {
        for (const f of fs.readdirSync(dir)) {
          if (!f.endsWith('.jsonl')) continue
          const mtime = fs.statSync(path.join(dir, f)).mtimeMs
          if (mtime < taskStartMs) continue
          if (!best || mtime > best.mtime) best = { mtime, uuid: f.replace('.jsonl', '') }
        }
      } catch {}
    }
  } catch {}
  return best ? best.uuid : null
}

const { EFFORT_ORDER, effortPolicy } = require('../scripts/effort')
function effortFor(model, effort) {
  if (/haiku/i.test(model || '')) return null
  const p = effortPolicy(model)
  if (!p) return effort || null
  if (!effort) return p.def
  return EFFORT_ORDER.indexOf(effort) > EFFORT_ORDER.indexOf(p.max) ? p.max : effort
}

// Flags only — the PROMPT is passed via stdin, never as an arg. With shell:true (needed to resolve
// `claude` on Windows) a spaced prompt arg gets re-split by the shell into separate words, which
// silently truncates it. stdin sidesteps that entirely.
function buildArgs(task, opts = {}) {
  const args = []
  if (task.mode === 'resume-full') {
    args.push('--resume', task.sessionId)
    // Collision escape hatch: resuming a session that's open in another Claude Code
    // process fails silently. --fork-session continues the same history under a NEW
    // session id, so the run completes without touching the live conversation.
    if (task.forkSession) args.push('--fork-session')
  } else if (opts.assignSessionId) {
    // Fresh run: pin the session UUID up front so we know EXACTLY which session this task created
    // and can resume that one — no most-recent-file guessing (which grabs the wrong conversation
    // when another session is active concurrently).
    args.push('--session-id', opts.assignSessionId)
  }
  if (task.model) args.push('--model', task.model)
  const effort = effortFor(task.model, task.effort)
  if (effort) args.push('--effort', effort)
  // Opt-in browser access: without --chrome a headless run gets no Claude-in-Chrome tools
  // (measured 2026-07-28). The other half of the requirement — no ANTHROPIC_API_KEY in the
  // env — scrubSecrets already guarantees. Off by default: a task that doesn't need the
  // browser shouldn't get one.
  if (task.chrome) args.push('--chrome')
  args.push('-p')
  // Unattended runs can't answer permission prompts; without this the session just replies with text
  // and "succeeds" without editing/committing. User-enabled (settings.skipPermissions, default ON) so
  // tasks complete seamlessly — a headless session runs anything with no gate, in the task's cwd.
  if (opts.skipPermissions) args.push('--dangerously-skip-permissions')
  return args
}

// OpenAI Codex models run through `codex exec` instead of claude. Routing is by model id —
// ponytail: prefix match, add a prefix here if OpenAI ships a family outside gpt-/codex-/oN.
const isCodexModel = (model) => /^(gpt-|codex-|o\d)/i.test(model || '')

// Limit fallback (Patrick, 2026-10-02): a run stopped by one subscription's limit gets ONE retry
// on the other provider — Claude → Codex, Codex → Claude — before Relay pauses for the cooldown.
// Fresh session in the same cwd (sessions don't cross providers), so the prompt says to pick up
// the partial work. Returns the task to run, or null when the fallback is off / not configured.
const FALLBACK_NOTE = 'Note: this task was started by another AI agent that stopped on its usage limit. ' +
  'Any partial work is in this directory — check git status and recent files, and continue from ' +
  'where it stopped rather than starting over.\n\nTask:\n'
function fallbackFor(task, settings) {
  if (settings.fallbackOnLimit === false || task.noFallback || task.recovery === 'agent') return null
  const toCodex = !isCodexModel(task.model)
  if (toCodex && task.chrome) return null // Codex has no Chrome tools: a browser task waits for the Claude reset
  const model = toCodex ? settings.fallbackCodexModel : settings.fallbackClaudeModel
  if (!model) return null
  let effort = task.effort || null
  if (!toCodex && (effort === 'ultra' || effort === 'persistent')) effort = 'max'
  if (/haiku/i.test(model)) effort = null // Haiku rejects --effort
  return { ...task, model, effort, mode: 'fresh', sessionId: null, forkSession: false,
    prompt: FALLBACK_NOTE + (task.prompt || 'continue') }
}

// The one-shot task that resumes `task` at `at` after a limit stop. Carries every per-task setting
// that changes how it runs (a dropped noFallback or chrome let the resume behave differently).
function resumeTaskFor(task, at, resumeCount, id, nowIso) {
  return {
    id,
    title: `Resume: ${task.title}`,
    prompt: task.prompt || 'continue',
    mode: task.mode === 'fresh' ? 'fresh' : (task.mode || 'resume-full'),
    sessionId: task.sessionId || null,
    projectPath: task.projectPath || '',
    model: task.model || null,
    effort: task.effort || null,
    noFallback: !!task.noFallback,
    recovery: task.recovery || 'inherit',
    chrome: !!task.chrome,
    ...(validMaxMinutes(task.maxMinutes) ? { maxMinutes: task.maxMinutes } : {}),
    schedule: { kind: 'once', at },
    status: 'scheduled',
    createdAt: nowIso,
    resumeOf: task.id,
    resumeCount,
  }
}

// Codex equivalent of buildArgs. Prompt still goes via stdin (`-`). Codex can't pin a session id
// up front, so fresh runs read it back from the "session id:" header (see runTask).
// --chrome and --fork-session have no codex equivalent and are ignored.
function buildCodexArgs(task, opts = {}) {
  const args = ['exec']
  if (task.mode === 'resume-full' && task.sessionId) args.push('resume', task.sessionId)
  if (task.model) args.push('-m', task.model)
  if (task.effort) args.push('-c', `model_reasoning_effort="${task.effort}"`)
  args.push('--skip-git-repo-check')
  // Same meaning as claude's --dangerously-skip-permissions: unattended runs can't answer approvals.
  if (opts.skipPermissions) args.push('--dangerously-bypass-approvals-and-sandbox')
  args.push('-')
  return args
}
const CODEX_SESSION_RE = /session id:\s*([0-9a-f-]{36})/i

// Limit detection heuristic — tuned against real limit-reached output.
// \b after every bare "limit"/"at" — without it, "limit" substring-matches "limiting"/"limitation"
// and "at" substring-matches "attempts"/"attaching" etc, false-triggering a stop on ordinary task
// prose (e.g. "password-reset attempts", "implemented rate limiting for the API").
const LIMIT_RE = /(usage|rate|session)\s+limit\b|limit reached|you'?ve hit your|resets?\s+at\b|try again (later|at\b)/i
const RESET_AT_RE = /resets?\s+at\s+([0-9]{1,2}[:.][0-9]{2}\s*(?:am|pm)?)/i

// Structural guard: a real limit stop TERMINATES the run, so the CLI's limit message is
// always the last thing printed. Only the output tail is signal — everything earlier is
// ordinary task prose, which may legitimately discuss limits ("implemented rate limiting",
// a task report about this very regex). Whole-output matching produced two real false
// positives (2026-07-10); tail-scoping removes the class, not just the phrases.
const LIMIT_TAIL = 300

function detectLimit(text) {
  if (!text) return { stopped: false, resetHint: null }
  const tail = text.slice(-LIMIT_TAIL)
  if (!LIMIT_RE.test(tail)) return { stopped: false, resetHint: null }
  const m = tail.match(RESET_AT_RE)
  return { stopped: true, resetHint: m ? m[1].trim() : null }
}

// Secret env-var scrubbing (security). A headless task runs with --dangerously-skip-permissions, so
// any secret left in its env could be exfiltrated by the model via tool use. Name-pattern blacklist
// (not a whitelist — a whitelist would break PATH, npm config, proxies). Covers name-shaped secrets
// (*_KEY/_TOKEN/_PASS…) and value-shaped ones (DATABASE_URL, *_DSN, connection strings).
// ponytail: blacklist ceiling — add a pattern here if a new secret shape shows up.
// Strong suffixes: no common env var / English word ends in these, so match as a plain suffix —
// catches concatenated forms like PGPASSWORD that have no underscore separator.
const SECRET_STRONG_RE = /(PASSWORD|PASSWD|SECRET|CREDENTIALS?|TOKEN)$/i
// Weak suffixes: real words/vars end in these (monKEY, comPASS, forMAT), so require a boundary
// (start-of-name or underscore) to avoid false strips.
const SECRET_WEAK_RE = /(^|_)(KEY|PASS|PAT|DSN|AUTH)$/i
// PWD bare is the Unix working directory (keep it); only a secret after an underscore (MYSQL_PWD).
const SECRET_PWD_RE = /_PWD$/i
// Value-shaped secrets: connection strings carry an embedded password.
const SECRET_CONN_RE = /(DATABASE_URL|CONNECTION_?STRING)$/i
// The CLI's own words when its login is missing or expired. A run that fails this way did no work, so one retry
// after a pause is safe (26 Oct: every catch-up run after a limit hold failed like this; an hour later all logged in).
function isNotLoggedIn(text) { return /Not logged in\s*·\s*Please run \/login/i.test(String(text || '')) }

function isSecretEnv(name) {
  return SECRET_STRONG_RE.test(name) || SECRET_WEAK_RE.test(name) || SECRET_PWD_RE.test(name) || SECRET_CONN_RE.test(name)
}

// Return a copy of `env` with the Anthropic API key and all matched secrets removed.
// ANTHROPIC_API_KEY is always dropped (security invariant — tasks must use the claude.ai
// subscription, never a billable API key), independent of the pattern match.
function scrubSecrets(env) {
  const out = { ...env }
  delete out.ANTHROPIC_API_KEY
  for (const k of Object.keys(out)) if (isSecretEnv(k)) delete out[k]
  return out
}

// Optional second Claude config dir. A one-line selector file in the home dir (~/.claude-account) holds
// Kill the whole process tree. On Windows we spawn via cmd.exe (shell:true), so child.kill()
// only kills the shell and leaves the claude process running headless — taskkill /T gets the tree.
function killTree(child) {
  if (!child) return
  if (process.platform === 'win32' && child.pid) {
    try { execFile('taskkill', ['/pid', String(child.pid), '/T', '/F']) } catch {}
  } else {
    try { child.kill() } catch {}
  }
}

// A run is stopped after 45 minutes, or after the task's own maxMinutes (up to 720).
const DEFAULT_MAX_MINUTES = 45
const validMaxMinutes = (n) => Number.isFinite(n) && n > 0 && n <= 720
const maxMinutesFor = (task) => validMaxMinutes(task.maxMinutes) ? task.maxMinutes : DEFAULT_MAX_MINUTES
// Time spent waiting in a queue does not count. The run gets RELAY_WAIT_FILE in its environment; whatever it waits for
// touches that file at least once a minute. No fresh touch = working time, so a waiter that dies stops the pause.
// Returns tick(now) -> true once the working time is used up, or 12 h of waiting on top of it.
const WAIT_FRESH_MS = 60_000
const MAX_WAIT_MS = 12 * 3600_000
function runClock(limitMs, waitFile, start = Date.now()) {
  let worked = 0, last = start
  return (now = Date.now()) => {
    let touched = 0
    try { touched = fs.statSync(waitFile).mtimeMs } catch {}
    if (!touched || now - touched > WAIT_FRESH_MS) worked += now - last
    last = now
    return worked >= limitMs || now - start >= limitMs + MAX_WAIT_MS
  }
}

// Runs the task. Resolves { exitCode, status, logPath, resetHint }.
// opts: { command, cwd, onStart(child) }
function runTask(task, opts = {}) {
  const codex = isCodexModel(task.model)
  const command = codex ? 'codex' : (opts.command || 'claude')
  return new Promise((resolve) => {
    const dir = logsDir()
    fs.mkdirSync(dir, { recursive: true })
    const logPath = path.join(dir, `${task.id}-${Date.now()}.log`)
    const logStream = fs.createWriteStream(logPath, { flags: 'a' })
    const promptText = task.prompt && task.prompt.trim() ? task.prompt : 'continue'
    // Fresh runs get a pinned session UUID so the resume chain always targets the same conversation.
    // Resume runs continue task.sessionId (claude --resume keeps the id unless --fork-session).
    const assignSessionId = task.mode === 'resume-full' || codex ? null : randomUUID()
    const args = codex ? buildCodexArgs(task, opts) : buildArgs(task, { ...opts, assignSessionId })
    logStream.write(`# Relay run @ ${new Date().toISOString()}\n$ ${command} ${args.join(' ')}\n# cwd: ${opts.cwd || process.cwd()}\n# prompt (via stdin): ${promptText.slice(0, 300)}\n\n`)

    const maxMinutes = maxMinutesFor(task)
    const waitFile = path.join(dir, `${task.id}.waiting`)
    try { fs.unlinkSync(waitFile) } catch {}
    const taskStartMs = Date.now()
    let output = ''
    let codexSessionId = null
    let child
    try {
      const spawnEnv = codex ? scrubSecrets(process.env) : configDirEnv(scrubSecrets(process.env))
      spawnEnv.RELAY_WAIT_FILE = waitFile
      if (process.platform === 'win32') {
        spawnEnv.SystemRoot = spawnEnv.SystemRoot || 'C:\\Windows'
        spawnEnv.ComSpec    = spawnEnv.ComSpec    || 'C:\\Windows\\System32\\cmd.exe'
      }
      child = spawn(command, args, {
        cwd: opts.cwd || undefined,
        shell: process.platform === 'win32' ? (spawnEnv.ComSpec) : false,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: spawnEnv,
      })
    } catch (err) {
      logStream.write(`\n[spawn error] ${err.message}\n`)
      logStream.end()
      return resolve({ exitCode: -1, status: 'failed', logPath, resetHint: null })
    }

    if (typeof opts.onStart === 'function') opts.onStart(child)

    // Feed the prompt via stdin (immune to shell arg-splitting), then close it.
    try { child.stdin.write(promptText); child.stdin.end() } catch {}

    // Keep only the tail in memory — detectLimit needs the end of the output, and a chatty
    // 45-min run can produce hundreds of MB (the full text still goes to the log file).
    const OUTPUT_CAP = 65536
    const append = (s) => {
      output = (output + s).slice(-OUTPUT_CAP)
      // The header prints first, before the tail cap can drop it.
      if (codex && !codexSessionId) { const m = output.match(CODEX_SESSION_RE); if (m) codexSessionId = m[1] }
    }
    child.stdout && child.stdout.on('data', d => { const s = d.toString(); append(s); logStream.write(s) })
    child.stderr && child.stderr.on('data', d => { const s = d.toString(); append(s); logStream.write(s) })

    child.on('error', err => {
      clearInterval(timeout)
      if (!logStream.writableEnded) {
        logStream.write(`\n[error] ${err.message}\n`)
        logStream.end()
      }
      resolve({ exitCode: -1, status: 'failed', logPath, resetHint: null })
    })

    // Hard timeout — a process that is still there when its time is up is killed.
    // Prevents the scheduler from blocking forever on a hung task (e.g. Claude Code
    // pausing for user input after hitting a session limit with stdin already closed).
    const timeUp = runClock(maxMinutes * 60_000, waitFile, taskStartMs)
    const timeout = setInterval(() => {
      if (!timeUp()) return
      clearInterval(timeout)
      killTree(child)
      if (!logStream.writableEnded) {
        logStream.write('\n\n[timeout] process exceeded ' + maxMinutes + ' min — killed\n')
        logStream.end()
      }
      resolve({ exitCode: -1, status: 'failed', logPath, resetHint: null })
    }, opts.tickMs || 5000)

    child.on('close', code => {
      clearInterval(timeout)
      try { fs.unlinkSync(waitFile) } catch {}
      const limit = detectLimit(output)
      let status = code === 0 ? 'succeeded' : 'failed'
      if (limit.stopped) status = 'stopped'
      // Deterministic: the session we pinned (fresh) or continued (resume). A forked resume
      // writes to a NEW id only the heuristic can find. Last resort otherwise — so the
      // resume chain stays on the originating session.
      // A missing Codex header must never attach an unrelated Claude conversation.
      const resultSessionId = codex
        ? codexSessionId || (task.mode === 'resume-full' ? task.sessionId : null)
        : assignSessionId || (!task.forkSession && task.sessionId) || findResultSession(taskStartMs)
      if (!logStream.writableEnded) {
        logStream.write(`\n\n[exit ${code}] status=${status}${limit.resetHint ? ` resetHint=${limit.resetHint}` : ''}\n`)
        if (resultSessionId) logStream.write(`# session: ${resultSessionId}\n`)
        logStream.end()
      }
      // outputLen: collision detector — a resume that dies having printed NOTHING is the
      // silent session-collision signature (vs a real failure, which always prints something).
      resolve({ exitCode: code, status, logPath, resetHint: limit.resetHint, resultSessionId: resultSessionId || null, outputLen: output.trim().length, notLoggedIn: status === 'failed' && isNotLoggedIn(output) })
    })
  })
}

module.exports = { validMaxMinutes, maxMinutesFor, runClock, isNotLoggedIn, runTask, buildArgs, effortFor, effortPolicy, EFFORT_ORDER, buildCodexArgs, isCodexModel, fallbackFor, resumeTaskFor, detectLimit, isSecretEnv, scrubSecrets, configDirEnv, killTree }
