'use strict'
// Relay test suite — assert-based, no framework. Covers the load-bearing, UNWATCHED logic:
// the reset math + usage normalisation that decide *when* a walked-away job resumes, the limit
// detector that decides *whether* it resumes, and the security scrub that decides what secrets a
// headless (--dangerously-skip-permissions) task can see. A silent bug in any of these = "I came
// back to nothing done" or a leaked credential. Runs in `npm run check`.
const assert = require('assert')
const { normPct, pickResetAt, isLimitFalsePositive, isAtLimit } = require('../src/usage')
const scheduler = require('../src/scheduler')
const { detectLimit, isSecretEnv, scrubSecrets, configDirEnv, buildArgs, buildCodexArgs, isCodexModel, fallbackFor, resumeTaskFor } = require('../src/executor')

let pass = 0, fail = 0
const fails = []
function check(name, fn) {
  try { fn(); pass++ }
  catch (e) { fail++; fails.push(`  ✗ ${name}\n      ${e.message}`) }
}
const DAY = 86400000

// ── codex phasing — Codex runs start >= 5h apart (one run can eat the 5h allowance) ──
{
  const H = 3600e3, now = Date.parse('2026-10-02T12:00:00Z')
  const tasks = [{ model: 'gpt-6.1-sol', lastRunAt: new Date(now - 2 * H).toISOString() },
                 { model: 'claude-sonnet-5-5', lastRunAt: new Date(now - 0.1 * H).toISOString() }]
  const last = scheduler.lastCodexStart(tasks)
  check('codex gap: last start ignores claude runs', () => assert.strictEqual(last, now - 2 * H))
  check('codex gap: codex task 2h after a codex run is held', () => assert.strictEqual(scheduler.codexHeld({ model: 'gpt-6.1-sol' }, last, {}, now), true))
  check('codex gap: claude task never held', () => assert.strictEqual(scheduler.codexHeld({ model: 'claude-sonnet-5-5' }, last, {}, now), false))
  check('codex gap: released after 5h', () => assert.strictEqual(scheduler.codexHeld({ model: 'gpt-6.1-sol' }, last, {}, now + 3.1 * H), false))
  check('codex gap: codexGapHours setting respected', () => assert.strictEqual(scheduler.codexHeld({ model: 'gpt-6.1-sol' }, last, { codexGapHours: 1 }, now), false))
  check('codex gap: no previous codex run → not held', () => assert.strictEqual(scheduler.codexHeld({ model: 'gpt-6.1-sol' }, 0, {}, now), false))
}

// ── normPct — the field that pinned both gauges to 100% twice ─────────────────
check('normPct: used_percentage 25 → 25', () => assert.strictEqual(normPct({ used_percentage: 25 }), 25))
check('normPct: utilization 25 → 25', () => assert.strictEqual(normPct({ utilization: 25 }), 25))
check('normPct: utilization 1 → 1 (REGRESSION: was 100)', () => assert.strictEqual(normPct({ utilization: 1 }), 1))
check('normPct: utilization 100 → 100 (real limit fires)', () => assert.strictEqual(normPct({ utilization: 100 }), 100))
check('normPct: utilization 0 → 0', () => assert.strictEqual(normPct({ utilization: 0 }), 0))
check('normPct: 150 clamps to 100', () => assert.strictEqual(normPct({ utilization: 150 }), 100))
check('normPct: -5 clamps to 0', () => assert.strictEqual(normPct({ utilization: -5 }), 0))
check('normPct: 24.6 rounds to 25', () => assert.strictEqual(normPct({ used_percentage: 24.6 }), 25))
check('normPct: prefers used_percentage over utilization', () => assert.strictEqual(normPct({ used_percentage: 99, utilization: 1 }), 99))
check('normPct: null window → null', () => assert.strictEqual(normPct(null), null))
check('normPct: no usable field → null', () => assert.strictEqual(normPct({ resets_at: 123 }), null))

// ── pickResetAt — weekly-vs-session reset selection ───────────────────────────
const W = Date.now() + 7 * DAY, S = Date.now() + 3600e3
check('pickResetAt: weekly at 100% binds to weekly reset', () =>
  assert.strictEqual(pickResetAt({ weeklyPct: 100, weeklyResetsAt: W, sessionResetsAt: S }), new Date(W).toISOString()))
check('pickResetAt: weekly under 100% → session reset', () =>
  assert.strictEqual(pickResetAt({ weeklyPct: 40, sessionResetsAt: S }), new Date(S).toISOString()))
check('pickResetAt: weekly 100% but no weekly ts → falls back to session', () =>
  assert.strictEqual(pickResetAt({ weeklyPct: 100, sessionResetsAt: S }), new Date(S).toISOString()))
check('pickResetAt: error usage → null', () => assert.strictEqual(pickResetAt({ error: 'x' }), null))
check('pickResetAt: null → null', () => assert.strictEqual(pickResetAt(null), null))
check('pickResetAt: no timestamps → null', () => assert.strictEqual(pickResetAt({ weeklyPct: 40 }), null))

// ── isLimitFalsePositive — API veto for text-detected limit stops ─────────────
check('falsePositive: both windows low (25/2) → veto (true)', () =>
  assert.strictEqual(isLimitFalsePositive({ sessionPct: 25, weeklyPct: 2 }), true))
check('falsePositive: session at limit (100/2) → real, no veto', () =>
  assert.strictEqual(isLimitFalsePositive({ sessionPct: 100, weeklyPct: 2 }), false))
check('falsePositive: weekly at limit (30/100) → real, no veto', () =>
  assert.strictEqual(isLimitFalsePositive({ sessionPct: 30, weeklyPct: 100 }), false))
check('falsePositive: 89/89 just under threshold → veto', () =>
  assert.strictEqual(isLimitFalsePositive({ sessionPct: 89, weeklyPct: 89 }), true))
check('falsePositive: 90/10 at threshold → real, no veto', () =>
  assert.strictEqual(isLimitFalsePositive({ sessionPct: 90, weeklyPct: 10 }), false))
check('falsePositive: API unavailable (null) → trust text, no veto', () =>
  assert.strictEqual(isLimitFalsePositive(null), false))
check('falsePositive: API error → trust text, no veto', () =>
  assert.strictEqual(isLimitFalsePositive({ error: 'not_logged_in' }), false))
check('falsePositive: incomplete pct (weekly null) → do not veto (avoid false negative)', () =>
  assert.strictEqual(isLimitFalsePositive({ sessionPct: 25, weeklyPct: null }), false))

// ── weekly-only plans — five_hour absent (Nov 2026): the weekly window alone decides ──
check('weekly-only: no 5h, weekly low (72) → veto', () =>
  assert.strictEqual(isLimitFalsePositive({ sessionPct: null, weeklyPct: 72 }), true))
check('weekly-only: no 5h, weekly at limit (100) → real, no veto', () =>
  assert.strictEqual(isLimitFalsePositive({ sessionPct: null, weeklyPct: 100 }), false))
check('weekly-only: no 5h and no weekly → do not veto', () =>
  assert.strictEqual(isLimitFalsePositive({ sessionPct: null, weeklyPct: null }), false))
check('weekly-only: isAtLimit ignores the missing 5h window', () => {
  assert.strictEqual(isAtLimit({ sessionPct: null, weeklyPct: 72 }), false)
  assert.strictEqual(isAtLimit({ sessionPct: null, weeklyPct: 100 }), true)
  assert.strictEqual(isAtLimit({ sessionPct: 100, weeklyPct: 10 }), true) // 5h still honoured if it returns
})
check('weekly-only: pickResetAt uses weekly at 100%, else null (no 5h reset)', () => {
  assert.strictEqual(pickResetAt({ sessionPct: null, weeklyPct: 100, weeklyResetsAt: W }), new Date(W).toISOString())
  assert.strictEqual(pickResetAt({ sessionPct: null, weeklyPct: 72, weeklyResetsAt: W, sessionResetsAt: null }), null)
})

// ── nextSessionReset — start + 5h, next future occurrence (local time) ────────
check('nextSessionReset: 02:00 from local midnight → same-day 07:00', () => {
  const from = new Date(2026, 6, 1, 0, 0, 0)
  const r = scheduler.nextSessionReset('02:00', from)
  assert.strictEqual(r.getHours(), 7); assert.strictEqual(r.getMinutes(), 0)
  assert.strictEqual(r.getDate(), 1); assert.strictEqual(r - from, 7 * 3600e3)
})
check('nextSessionReset: 02:00 from local 08:00 → next-day 07:00 (already passed)', () => {
  const from = new Date(2026, 6, 1, 8, 0, 0)
  const r = scheduler.nextSessionReset('02:00', from)
  assert.strictEqual(r.getHours(), 7); assert.strictEqual(r.getDate(), 2); assert.ok(r > from)
})
check('nextSessionReset: wraps hours past midnight (22:00 + 5h)', () => {
  const from = new Date(2026, 6, 1, 12, 0, 0)
  const r = scheduler.nextSessionReset('22:00', from) // 22+5 = 27 → 03:00 next day
  assert.strictEqual(r.getHours(), 3); assert.ok(r > from)
})

// ── nextWeeklyReset — next future occurrence of weekday + time (local) ────────
check('nextWeeklyReset: returns a future Monday 02:00', () => {
  const from = new Date(2026, 6, 1, 12, 0, 0)
  const r = scheduler.nextWeeklyReset('Monday', '02:00', from)
  assert.strictEqual(r.getDay(), 1); assert.strictEqual(r.getHours(), 2); assert.strictEqual(r.getMinutes(), 0)
  assert.ok(r > from)
})
check('nextWeeklyReset: when already on target, advances a full week', () => {
  const from = new Date(2026, 6, 1, 12, 0, 0)
  const first = scheduler.nextWeeklyReset('Monday', '02:00', from)
  const second = scheduler.nextWeeklyReset('Monday', '02:00', first) // from === target instant
  const delta = second - first
  assert.ok(delta >= 6.5 * DAY && delta <= 7.5 * DAY, `delta was ${delta / DAY}d`)
  assert.strictEqual(second.getDay(), 1)
})

// ── dueTime — schedule → epoch ms ─────────────────────────────────────────────
check('dueTime: once uses stored at', () => {
  const at = new Date(2026, 6, 1, 9, 0, 0).toISOString()
  assert.strictEqual(scheduler.dueTime({ schedule: { kind: 'once', at } }, {}), new Date(at).getTime())
})
check('dueTime: at-next-reset with stored at uses it', () => {
  const at = new Date(2026, 6, 2, 9, 0, 0).toISOString()
  assert.strictEqual(scheduler.dueTime({ schedule: { kind: 'at-next-reset', at } }, {}), new Date(at).getTime())
})
check('dueTime: at-next-reset without at computes session reset', () => {
  const t = scheduler.dueTime({ schedule: { kind: 'at-next-reset' } }, { sessionStartTime: '02:00' })
  assert.ok(Number.isFinite(t) && t > Date.now())
})
check('dueTime: unsupported kind → Infinity (never fires)', () =>
  assert.strictEqual(scheduler.dueTime({ schedule: { kind: 'cron' } }, {}), Infinity))
check('dueTime: repeat uses stored at', () => {
  const at = new Date(2026, 6, 3, 9, 0, 0).toISOString()
  assert.strictEqual(scheduler.dueTime({ schedule: { kind: 'repeat', n: 1, unit: 'days', at } }, {}), new Date(at).getTime())
})

// ── nextRepeat — recurring-task re-arm math ───────────────────────────────────
check('nextRepeat: minutes fast-forward lands on grid within one interval, even after months', () => {
  const at = new Date(2026, 0, 1, 0, 0, 0), from = new Date(2026, 6, 1, 0, 0, 7)
  const next = scheduler.nextRepeat({ n: 30, unit: 'minutes', at }, from)
  assert.ok(next > from && next - from <= 30 * 60e3)
  assert.strictEqual((next - at) % (30 * 60e3), 0)
})
check('nextRepeat: hours advance by n', () => {
  const next = scheduler.nextRepeat({ n: 4, unit: 'hours', at: new Date(2026, 6, 2, 8, 0, 0) }, new Date(2026, 6, 2, 9, 0, 0))
  assert.strictEqual(next.getTime(), new Date(2026, 6, 2, 12, 0, 0).getTime())
})
check('nextRepeat: days preserve local wall-clock time (DST-safe)', () => {
  const next = scheduler.nextRepeat({ n: 1, unit: 'days', at: new Date(2026, 2, 1, 9, 0, 0) }, new Date(2026, 5, 15))
  assert.strictEqual(next.getHours(), 9)
  assert.ok(next > new Date(2026, 5, 15))
})
check('nextRepeat: weeks keep the same weekday and time', () => {
  const at = new Date(2026, 6, 1, 10, 0, 0)
  const next = scheduler.nextRepeat({ n: 1, unit: 'weeks', at }, new Date(2026, 6, 20))
  assert.strictEqual(next.getDay(), at.getDay())
  assert.strictEqual(next.getHours(), 10)
})
// Regression, 2026-08-17: a Sunday weekly-limit hold used to rewrite every pending task's
// schedule.at to reset+30s*n. For repeats that is permanent — nextRepeat steps forward from `at` —
// so six dailies (12:00/14:00/15:00/19:41/21:00/21:50) were stuck at ~12:00 every day after.
// The hold is now one settings.holdUntil and must leave each task's own slot untouched.
// start() fires one tick synchronously, and the hold check sits before any await, so a plain
// sync assertion sees the outcome. runDueTask is likewise invoked before the first suspend.
function tickOnce(settings, task) {
  const ran = []
  scheduler.start({
    intervalMs: 60e3,
    getState: () => ({ tasks: [task], settings }),
    runDueTask: t => { ran.push(t.id); return Promise.resolve() },
  })()
  return ran
}
check('holdUntil pauses the queue without moving any task', () => {
  const at = new Date(Date.now() - 60e3).toISOString() // overdue: fires instantly unless held
  const task = { id: 't1', status: 'scheduled', schedule: { kind: 'repeat', n: 1, unit: 'days', at } }
  const ran = tickOnce({ holdUntil: new Date(Date.now() + 3600e3).toISOString() }, task)
  assert.strictEqual(ran.length, 0, 'held queue ran a task')
  assert.strictEqual(task.schedule.at, at, 'hold moved the task — the old rescheduleAllPending bug')
})
check('holdUntil in the past does not block (stale value stays inert)', () => {
  const at = new Date(Date.now() - 60e3).toISOString()
  const task = { id: 't1', status: 'scheduled', schedule: { kind: 'repeat', n: 1, unit: 'days', at } }
  assert.deepStrictEqual(tickOnce({ holdUntil: new Date(Date.now() - 3600e3).toISOString() }, task), ['t1'])
})
check('nextRepeat: a slot missed during a hold keeps its wall-clock time', () => {
  // Task due Sunday 14:00, held through to Monday 12:00 — next fire must be Monday 14:00, not noon.
  const next = scheduler.nextRepeat(
    { n: 1, unit: 'days', at: new Date(2026, 7, 16, 14, 0, 0) },
    new Date(2026, 7, 17, 12, 0, 0),
  )
  assert.strictEqual(next.getDate(), 17)
  assert.strictEqual(next.getHours(), 14)
  assert.strictEqual(next.getMinutes(), 0)
})
check('nextRepeat: future at returned unchanged', () => {
  const at = new Date(Date.now() + 3600e3)
  assert.strictEqual(scheduler.nextRepeat({ n: 1, unit: 'days', at }, new Date()).getTime(), at.getTime())
})
check('nextRepeat: garbage input → valid date, no throw/loop', () => {
  const next = scheduler.nextRepeat({ n: 'x', unit: 'days', at: 'not-a-date' }, new Date())
  assert.ok(next instanceof Date && !isNaN(next))
})

// ── detectLimit — the trigger for the whole walk-away promise ─────────────────
check('detectLimit: "usage limit" + "resets at 3:00pm" → stopped + hint', () => {
  const r = detectLimit("You've hit your usage limit. resets at 3:00pm")
  assert.strictEqual(r.stopped, true); assert.strictEqual(r.resetHint, '3:00pm')
})
check('detectLimit: "5-hour limit reached" → stopped', () => assert.strictEqual(detectLimit('5-hour limit reached').stopped, true))
check('detectLimit: "rate limit exceeded" → stopped', () => assert.strictEqual(detectLimit('rate limit exceeded').stopped, true))
check('detectLimit: normal success output → not stopped', () => assert.strictEqual(detectLimit('Done. 3 files changed, tests green.').stopped, false))
check('detectLimit: empty output → not stopped', () => assert.strictEqual(detectLimit('').stopped, false))
check('detectLimit: "delimiter" does not false-trigger on "limit"', () => assert.strictEqual(detectLimit('parsing delimiter tokens').stopped, false))
// KNOWN BRITTLENESS (documented, not failed): bare "resets at" in a task's own output trips it.
check('detectLimit: KNOWN false-positive — bare "resets at" trips (documented)', () =>
  assert.strictEqual(detectLimit('the cache resets at 02:00 nightly').stopped, true))
// REGRESSION: mr7hatbkh48kqb-1783648838861.log — a successful email-digest run (exit 0) got
// wrongly marked "stopped" because unanchored "resets?\s+at" substring-matched "reset" + the
// leading "at" of "attempts". Word-boundary fix in LIMIT_RE.
check('detectLimit: "no new password-reset attempts or Pay-in-4 activity" does not false-trigger', () =>
  assert.strictEqual(detectLimit('no new password-reset attempts or Pay-in-4 activity').stopped, false))
check('detectLimit: "implemented rate limiting for the API" does not false-trigger', () =>
  assert.strictEqual(detectLimit('implemented rate limiting for the API').stopped, false))
check('detectLimit: "try again attaching the file" does not false-trigger', () =>
  assert.strictEqual(detectLimit('please try again attaching the file').stopped, false))
// STRUCTURAL: a real limit stop terminates output, so only the tail is scanned. Limit-shaped
// prose buried mid-report (a task DISCUSSING limits — the 2026-07-10 fix-task false positive)
// must not trip; the same phrase as the final output must.
check('detectLimit: limit prose mid-output with a long tail after it → not stopped', () =>
  assert.strictEqual(detectLimit('Fixed the usage limit regex, resets at 3:00pm was matching prose. ' + 'x'.repeat(400) + ' All tests green.').stopped, false))
check('detectLimit: real limit message at end of long output → stopped + hint', () => {
  const r = detectLimit('x'.repeat(5000) + "\nYou've hit your usage limit. resets at 3:00pm")
  assert.strictEqual(r.stopped, true)
  assert.strictEqual(r.resetHint, '3:00pm')
})

// ── SECURITY: isSecretEnv — what gets stripped from a headless task's env ─────
for (const name of ['ANTHROPIC_API_KEY', 'GH_TOKEN', 'GITHUB_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'OPENAI_API_KEY',
  'DB_PASSWORD', 'MY_PASS', 'PGPASSWORD', 'MYSQL_PWD', 'SERVICE_CREDENTIAL', 'APP_CREDENTIALS', 'FOO_PAT',
  'MY_DSN', 'DATABASE_URL', 'PG_CONNECTION_STRING', 'REDIS_CONNECTIONSTRING'])
  check(`isSecretEnv: strips ${name}`, () => assert.strictEqual(isSecretEnv(name), true))
for (const name of ['PATH', 'PWD', 'HOME', 'LANG', 'TEMP', 'APPDATA', 'SystemRoot', 'ComSpec',
  'npm_config_registry', 'COMPASS', 'MONKEY', 'BASE_URL_PATH', 'NODE_ENV'])
  check(`isSecretEnv: keeps ${name}`, () => assert.strictEqual(isSecretEnv(name), false))

// ── SECURITY: scrubSecrets — the invariant CLAUDE.md mandates ─────────────────
check('scrubSecrets: ANTHROPIC_API_KEY always removed (cost-safety invariant)', () => {
  assert.strictEqual(scrubSecrets({ ANTHROPIC_API_KEY: 'sk-x', PATH: '/usr/bin' }).ANTHROPIC_API_KEY, undefined)
})
check('scrubSecrets: removes matched secrets, keeps benign vars', () => {
  const out = scrubSecrets({ GH_TOKEN: 't', DATABASE_URL: 'postgres://u:p@h/db', PATH: '/b', HOME: '/h' })
  assert.strictEqual(out.GH_TOKEN, undefined); assert.strictEqual(out.DATABASE_URL, undefined)
  assert.strictEqual(out.PATH, '/b'); assert.strictEqual(out.HOME, '/h')
})
check('scrubSecrets: does not mutate the input env', () => {
  const env = { GH_TOKEN: 't', PATH: '/b' }
  scrubSecrets(env)
  assert.strictEqual(env.GH_TOKEN, 't') // original untouched
})

// ── configDirEnv: the ~/.claude-account selector picks the Claude config dir per run ──
{
  const cfs = require('fs'), cos = require('os'), cpath = require('path')
  const home = cfs.mkdtempSync(cpath.join(cos.tmpdir(), 'relay-acct-'))
  const sel = (v) => v == null ? cfs.rmSync(cpath.join(home, '.claude-account'), { force: true }) : cfs.writeFileSync(cpath.join(home, '.claude-account'), v)
  check('configDirEnv: no selector file leaves the env as it was', () => {
    sel(null); const env = { PATH: '/b' }
    assert.strictEqual(configDirEnv(env, home), env); assert.strictEqual(env.CLAUDE_CONFIG_DIR, undefined)
  })
  check('configDirEnv: "a" leaves CLAUDE_CONFIG_DIR unset', () => {
    sel('a\r\n'); assert.strictEqual(configDirEnv({ PATH: '/b' }, home).CLAUDE_CONFIG_DIR, undefined)
  })
  check('configDirEnv: "b" sets CLAUDE_CONFIG_DIR to ~/.claude-b without mutating the input', () => {
    sel(' B\n'); const env = { PATH: '/b' }
    const out = configDirEnv(env, home)
    assert.strictEqual(out.CLAUDE_CONFIG_DIR, cpath.join(home, '.claude-b')); assert.strictEqual(out.PATH, '/b')
    assert.strictEqual(env.CLAUDE_CONFIG_DIR, undefined)
  })
  check('configDirEnv: an unknown value is treated as the default', () => {
    sel('c'); assert.strictEqual(configDirEnv({ PATH: '/b' }, home).CLAUDE_CONFIG_DIR, undefined)
  })
}

// ── SECURITY/correctness: buildArgs — flags + no API key, resume targeting ────
check('buildArgs: fresh task with skipPermissions', () => {
  const a = buildArgs({ mode: 'fresh' }, { skipPermissions: true })
  assert.ok(a.includes('-p')); assert.ok(a.includes('--dangerously-skip-permissions')); assert.ok(!a.includes('--resume'))
})
check('buildArgs: skipPermissions off omits the dangerous flag', () => {
  assert.ok(!buildArgs({ mode: 'fresh' }, { skipPermissions: false }).includes('--dangerously-skip-permissions'))
})
check('buildArgs: resume-full targets the session', () => {
  const a = buildArgs({ mode: 'resume-full', sessionId: 'abc123' }, {})
  assert.strictEqual(a[a.indexOf('--resume') + 1], 'abc123')
})
check('isCodexModel: gpt-* routes to codex, claude-* does not', () => {
  assert.ok(isCodexModel('gpt-6-sol')); assert.ok(isCodexModel('gpt-5.5'))
  assert.ok(!isCodexModel('claude-opus-5-5')); assert.ok(!isCodexModel('')); assert.ok(!isCodexModel(null))
})
const FB = { fallbackClaudeModel: 'claude-sonnet-5-5', fallbackCodexModel: 'gpt-6.1-sol' }
check('fallbackFor: Claude limit → Codex, fresh session, same effort, continue-note prompt', () => {
  const f = fallbackFor({ model: 'claude-opus-5-5', effort: 'high', mode: 'resume-full', sessionId: 's1', prompt: 'build X' }, FB)
  assert.strictEqual(f.model, 'gpt-6.1-sol'); assert.strictEqual(f.effort, 'high')
  assert.strictEqual(f.mode, 'fresh'); assert.strictEqual(f.sessionId, null)
  assert.ok(f.prompt.endsWith('build X')); assert.ok(/partial work/.test(f.prompt))
})
check('fallbackFor: default (no model) counts as Claude → Codex', () => {
  assert.strictEqual(fallbackFor({ model: '' }, FB).model, 'gpt-6.1-sol')
})
check('fallbackFor: Codex limit → Claude, ultra maps to max', () => {
  const f = fallbackFor({ model: 'gpt-6-sol', effort: 'ultra' }, FB)
  assert.strictEqual(f.model, 'claude-sonnet-5-5'); assert.strictEqual(f.effort, 'max')
})
check('fallbackFor: Haiku fallback drops effort', () => {
  assert.strictEqual(fallbackFor({ model: 'gpt-5.5', effort: 'high' }, { fallbackClaudeModel: 'claude-haiku-4-5-20251001' }).effort, null)
})
check('fallbackFor: task.noFallback keeps the task on its provider', () => {
  assert.strictEqual(fallbackFor({ model: 'opus', noFallback: true }, FB), null)
})
check('fallbackFor: a Chrome task never falls back to Codex (Codex has no Chrome tools)', () => {
  assert.strictEqual(fallbackFor({ model: 'claude-sonnet-5-5', chrome: true }, FB), null)
  assert.strictEqual(fallbackFor({ model: 'gpt-6.1-sol', chrome: true }, FB).model, 'claude-sonnet-5-5')
})
check('resumeTaskFor: the resume keeps noFallback and chrome, so it falls back no more than the original', () => {
  const orig = { id: 'o1', title: 'T', model: 'claude-sonnet-5-5', noFallback: true, chrome: true, mode: 'resume-full', sessionId: 's1' }
  const r = resumeTaskFor(orig, '2026-10-02T05:00:00.000Z', 1, 'r1', '2026-10-02T00:00:00.000Z')
  assert.strictEqual(r.noFallback, true); assert.strictEqual(r.chrome, true)
  assert.deepStrictEqual(r.schedule, { kind: 'once', at: '2026-10-02T05:00:00.000Z' })
  assert.strictEqual(r.resumeOf, 'o1'); assert.strictEqual(r.sessionId, 's1')
  assert.strictEqual(fallbackFor(r, FB), null)
  assert.strictEqual(fallbackFor(resumeTaskFor({ id: 'o2', title: 'U', model: 'claude-sonnet-5-5', chrome: true }, 'x', 1, 'r2', 'y'), FB), null)
})
check('fallbackFor: off or unconfigured → null', () => {
  assert.strictEqual(fallbackFor({ model: 'claude-sonnet-5-5' }, { ...FB, fallbackOnLimit: false }), null)
  assert.strictEqual(fallbackFor({ model: 'claude-sonnet-5-5' }, {}), null)
})
check('buildCodexArgs: fresh — model, effort, bypass, prompt from stdin', () => {
  const a = buildCodexArgs({ mode: 'fresh', model: 'gpt-6-sol', effort: 'ultra' }, { skipPermissions: true })
  assert.deepStrictEqual(a, ['exec', '-m', 'gpt-6-sol', '-c', 'model_reasoning_effort="ultra"', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', '-'])
})
check('buildCodexArgs: resume-full targets the session, no bypass when off', () => {
  const a = buildCodexArgs({ mode: 'resume-full', sessionId: 'abc', model: 'gpt-5.5' }, { skipPermissions: false })
  assert.deepStrictEqual(a.slice(0, 3), ['exec', 'resume', 'abc']); assert.ok(!a.includes('--dangerously-bypass-approvals-and-sandbox'))
})
check('buildArgs: fresh pins assigned --session-id (deterministic resume target)', () => {
  const a = buildArgs({ mode: 'fresh' }, { assignSessionId: 'uuid-1' })
  assert.strictEqual(a[a.indexOf('--session-id') + 1], 'uuid-1'); assert.ok(!a.includes('--resume'))
})
check('buildArgs: resume ignores assignSessionId (continues existing, no --session-id)', () => {
  const a = buildArgs({ mode: 'resume-full', sessionId: 'abc123' }, { assignSessionId: 'uuid-1' })
  assert.ok(!a.includes('--session-id')); assert.strictEqual(a[a.indexOf('--resume') + 1], 'abc123')
})
check('buildArgs: forkSession adds --fork-session after --resume (collision escape)', () => {
  const a = buildArgs({ mode: 'resume-full', sessionId: 'abc123', forkSession: true }, {})
  assert.ok(a.includes('--fork-session')); assert.strictEqual(a[a.indexOf('--resume') + 1], 'abc123')
})
check('buildArgs: no --fork-session unless the collision guard set it', () => {
  assert.ok(!buildArgs({ mode: 'resume-full', sessionId: 'abc123' }, {}).includes('--fork-session'))
  assert.ok(!buildArgs({ mode: 'fresh', forkSession: true }, {}).includes('--fork-session')) // fresh never forks
})
check('buildArgs: model + effort forwarded when set', () => {
  const a = buildArgs({ mode: 'fresh', model: 'claude-opus-4-8', effort: 'high' }, {})
  assert.strictEqual(a[a.indexOf('--model') + 1], 'claude-opus-4-8')
  assert.strictEqual(a[a.indexOf('--effort') + 1], 'high')
})
check('buildArgs: no model/effort flags when unset', () => {
  const a = buildArgs({ mode: 'fresh' }, {})
  assert.ok(!a.includes('--model')); assert.ok(!a.includes('--effort'))
})
check('buildArgs: --chrome only when the task opts in', () => {
  assert.ok(buildArgs({ mode: 'fresh', chrome: true }, {}).includes('--chrome'))
  assert.ok(!buildArgs({ mode: 'fresh' }, {}).includes('--chrome'))
})

// ── relay CLI: --model/--effort are mandatory ────────────────────────────────
// A task scheduled without them inherits the Claude CLI's interactive default, which changes
// between CLI releases — an unattended run can silently land on a premium model.
const { spawnSync } = require('child_process')
const fs = require('fs'), os = require('os'), path = require('path')
const CLI = path.join(__dirname, '..', 'scripts', 'relay.js')
const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-test-')) // store path comes from APPDATA/HOME — keep the real store out of this
const cli = (...args) => spawnSync(process.execPath, [CLI, 'schedule', '--at', '+5m', '--prompt', 'x', ...args],
  { encoding: 'utf8', env: { ...process.env, APPDATA: SANDBOX, HOME: SANDBOX, USERPROFILE: SANDBOX, XDG_CONFIG_HOME: SANDBOX } })

check('cli schedule: the synced store write lands a parseable store with the task, no .tmp left', () => {
  const r = cli('--model', 'claude-sonnet-5-5', '--effort', 'high', '--title', 'sync-write')
  assert.strictEqual(r.status, 0, r.stderr)
  const file = path.join(SANDBOX, 'relay', 'relay-data.json')
  assert.ok(JSON.parse(fs.readFileSync(file, 'utf8')).tasks.some(t => t.title === 'sync-write'))
  assert.ok(!fs.existsSync(file + '.tmp'))
})
check('cli schedule: no --model → exits 1', () => {
  const r = cli()
  assert.strictEqual(r.status, 1); assert.match(r.stderr, /--model is required/)
})
check('cli schedule: --model with no value → exits 1 (bare flag parses to boolean true)', () => {
  const r = cli('--model', '--effort', 'high')
  assert.strictEqual(r.status, 1); assert.match(r.stderr, /--model is required/)
})
check('cli schedule: --model without --effort → exits 1', () => {
  const r = cli('--model', 'claude-sonnet-5')
  assert.strictEqual(r.status, 1); assert.match(r.stderr, /--effort is required/)
})
check('cli schedule: Haiku + --effort → exits 1 (the Claude CLI rejects effort on Haiku)', () => {
  const r = cli('--model', 'claude-haiku-4-5-20251001', '--effort', 'high')
  assert.strictEqual(r.status, 1); assert.match(r.stderr, /not supported on Haiku/)
})
check('cli schedule: every Opus/Fable above high → exits 1; high → accepted', () => {
  for (const m of ['claude-opus-5-5', 'claude-opus-4-8', 'claude-fable-5-1', 'claude-fable-5'])
    for (const e of ['xhigh', 'max']) {
      const r = cli('--model', m, '--effort', e)
      assert.strictEqual(r.status, 1, m + ' ' + e); assert.match(r.stderr, /capped at --effort high/)
    }
  assert.strictEqual(cli('--model', 'claude-fable-5-1', '--effort', 'high').status, 0)
  assert.strictEqual(cli('--model', 'claude-sonnet-5', '--effort', 'max').status, 0)
})
check('buildArgs: Opus/Fable effort clamps to high, Opus 5.5 unset → medium; others untouched', () => {
  const eff = (t) => { const a = buildArgs(t, {}); return a.includes('--effort') ? a[a.indexOf('--effort') + 1] : null }
  assert.strictEqual(eff({ model: 'claude-opus-5-5', effort: 'max' }), 'high')
  assert.strictEqual(eff({ model: 'claude-opus-5-5', effort: 'xhigh' }), 'high')
  assert.strictEqual(eff({ model: 'claude-opus-5-5', effort: 'low' }), 'low')
  assert.strictEqual(eff({ model: 'claude-opus-5-5' }), 'medium')
  assert.strictEqual(eff({ model: 'claude-fable-5-1', effort: 'max' }), 'high')
  assert.strictEqual(eff({ model: 'claude-opus-4-7', effort: 'xhigh' }), 'high')
  assert.strictEqual(eff({ model: 'claude-fable-5-1' }), null)
  assert.strictEqual(eff({ model: 'claude-sonnet-5', effort: 'max' }), 'max')
  assert.strictEqual(eff({ model: 'claude-sonnet-5' }), null)
})
check('cli schedule: Haiku without --effort → accepted', () => {
  const r = cli('--model', 'claude-haiku-4-5-20251001')
  assert.strictEqual(r.status, 0, r.stderr)
})
check('cli schedule: model + effort → accepted, both persisted on the task', () => {
  const r = cli('--model', 'claude-sonnet-5', '--effort', 'high')
  assert.strictEqual(r.status, 0, r.stderr)
  const db = JSON.parse(fs.readFileSync(path.join(SANDBOX, 'relay', 'relay-data.json'), 'utf8'))
  assert.strictEqual(db.tasks[0].model, 'claude-sonnet-5')
  assert.strictEqual(db.tasks[0].effort, 'high')
})
// Browser access has to be reachable from the CLI: agents schedule through it and can't tick
// the app's "Browser access" box, so without --chrome a browser task silently runs tool-less.
check('cli schedule: --chrome persists chrome:true; omitted → false', () => {
  const readTop = () => JSON.parse(fs.readFileSync(path.join(SANDBOX, 'relay', 'relay-data.json'), 'utf8')).tasks[0]
  assert.strictEqual(cli('--model', 'claude-sonnet-5', '--effort', 'high', '--chrome').status, 0)
  assert.strictEqual(readTop().chrome, true)
  assert.strictEqual(cli('--model', 'claude-sonnet-5', '--effort', 'high').status, 0)
  assert.strictEqual(readTop().chrome, false)
})
try { fs.rmSync(SANDBOX, { recursive: true, force: true }) } catch {}

// ── transcript reads: the task modal and the usage gauge must not read 1.3GB ──
// Both used to slurp whole transcripts: opening "Add task" cost 3.7s, and every 30s gauge refresh
// re-parsed ~90MB on the main process. Metadata is head-only now; turns are cached per mtime+size.
{
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-home-'))
  const projDir = path.join(home, '.claude', 'projects', '-c--proj')
  fs.mkdirSync(projDir, { recursive: true })
  const file = path.join(projDir, '11111111-2222-3333-4444-555555555555.jsonl')
  const turn = (mins, model, out) => JSON.stringify({
    type: 'assistant', timestamp: new Date(Date.now() - mins * 60e3).toISOString(),
    message: { model, usage: { input_tokens: 10, output_tokens: out, cache_creation_input_tokens: 5 } },
  })
  fs.writeFileSync(file, [
    JSON.stringify({ type: 'user', cwd: 'C:\\proj', message: { role: 'user', content: 'first ask' } }),
    JSON.stringify({ type: 'ai-title', aiTitle: 'Session title' }),
    turn(10, 'claude-sonnet-5', 100),
    'x'.repeat(400 * 1024), // past the 256KB head window — must not be needed for metadata
  ].join('\n') + '\n')

  const prevHome = process.env.HOME, prevProfile = process.env.USERPROFILE
  process.env.HOME = home; process.env.USERPROFILE = home
  try {
    delete require.cache[require.resolve('../src/tracker')]
    delete require.cache[require.resolve('../src/sessions')]
    const tracker = require('../src/tracker')
    const sessions = require('../src/sessions')

    check('sessions: metadata comes from the head, not the whole file', () => {
      const s = sessions.listSessions()
      assert.strictEqual(s.length, 1)
      assert.strictEqual(s[0].title, 'Session title')
      assert.strictEqual(s[0].cwd, 'C:\\proj')
      assert.match(s[0].preview, /first ask/)
    })
    check('collectTurns: reads turns in window', () => {
      const t = tracker.collectTurns(Date.now() - 3600e3)
      assert.strictEqual(t.length, 1); assert.strictEqual(t[0].load, 115)
    })
    check('collectTurns: cache invalidates when the transcript grows (REGRESSION: stale gauge)', () => {
      fs.appendFileSync(file, turn(1, 'claude-opus-5', 50) + '\n')
      const t = tracker.collectTurns(Date.now() - 3600e3)
      assert.strictEqual(t.length, 2)
      assert.ok(t.some(x => /opus/.test(x.model)), 'appended turn missing — cache served a stale parse')
    })
    check('collectTurns: window filter still applies to cached turns', () => {
      assert.strictEqual(tracker.collectTurns(Date.now() - 5 * 60e3).length, 1) // only the 1-min-old turn
    })
    // Incremental reads (8 Oct: a 1 GB transcript re-read whole on every refresh, ~2 GB per call).
    check('collectTurns: a half-written last line is picked up once it is finished', () => {
      const line = turn(2, 'claude-haiku-4-5', 7)
      fs.appendFileSync(file, line.slice(0, 40))                 // the writer is mid-line
      assert.strictEqual(tracker.collectTurns(Date.now() - 3600e3).length, 2)
      fs.appendFileSync(file, line.slice(40) + '\n')
      const t = tracker.collectTurns(Date.now() - 3600e3)
      assert.strictEqual(t.length, 3); assert.ok(t.some(x => /haiku/.test(x.model)))
    })
    check('collectTurns: a huge transcript is read from its last 64 MB only, and only new bytes after', () => {
      const big = path.join(projDir, '99999999-0000-0000-0000-000000000000.jsonl')
      const pad = 'p'.repeat(1024 * 1024)
      const fd = fs.openSync(big, 'w')
      fs.writeSync(fd, turn(30, 'old-beyond-tail', 1) + '\n')            // more than 64 MB before the end
      for (let i = 0; i < 70; i++) fs.writeSync(fd, pad + '\n')
      fs.writeSync(fd, turn(20, 'inside-tail', 1) + '\n')
      fs.closeSync(fd)
      const t1 = tracker.collectTurns(Date.now() - 3600e3).map(x => x.model)
      assert.ok(t1.includes('inside-tail'), 'turn inside the tail missing')
      assert.ok(!t1.includes('old-beyond-tail'), 'read further back than the tail')
      const rssBefore = process.memoryUsage().rss
      fs.appendFileSync(big, turn(1, 'appended', 1) + '\n')
      const t2 = tracker.collectTurns(Date.now() - 3600e3).map(x => x.model)
      assert.ok(t2.includes('appended') && t2.includes('inside-tail'), 'append lost earlier or new turns')
      assert.ok(process.memoryUsage().rss - rssBefore < 32 * 1024 * 1024, 'second read was not incremental')
      fs.unlinkSync(big)
    })
    check('collectTurns: a tail that starts inside a multi-byte character loses nothing on the next append (Astra 7664)', () => {
      const f2 = path.join(projDir, '88888888-0000-0000-0000-000000000000.jsonl')
      const first = turn(5, 'mb-one', 1) + '\n'
      // The tail is the LAST 64 MiB, so its first byte is size - 64 MiB. Fill the region it lands in with
      // 'é' (2 bytes each) and make sure it lands on the second byte of one.
      const TAIL = 64 * 1024 * 1024
      const L = Buffer.byteLength(first)
      const fd = fs.openSync(f2, 'w')
      fs.writeSync(fd, first)
      const chunk = Buffer.from('é'.repeat(512 * 1024))                     // 1 MiB of 2-byte chars
      for (let i = 0; i < 66; i++) fs.writeSync(fd, chunk)
      fs.writeSync(fd, '\n' + turn(4, 'mb-two', 1) + '\n')
      fs.closeSync(fd)
      if ((fs.statSync(f2).size - TAIL - L) % 2 === 0) fs.appendFileSync(f2, ' ')  // odd offset into the 'é' run = mid-character
      assert.strictEqual((fs.statSync(f2).size - TAIL - L) % 2, 1, 'fixture: tail does not start mid-character')
      const t1 = tracker.collectTurns(Date.now() - 3600e3).map(x => x.model)
      assert.ok(t1.includes('mb-two'), 'turn inside the tail missing')
      fs.appendFileSync(f2, turn(1, 'mb-three', 1) + '\n')
      const t2 = tracker.collectTurns(Date.now() - 3600e3).map(x => x.model)
      fs.unlinkSync(f2)
      assert.ok(t2.includes('mb-three'), 'appended turn lost after a mid-character tail start')
    })
    check('snapshot: weekly-only usage.json (no five_hour) → live, session hidden (null), weekly kept', () => {
      fs.mkdirSync(path.join(home, '.relay'), { recursive: true })
      const ts = Math.floor(Date.now() / 1000)
      fs.writeFileSync(path.join(home, '.relay', 'usage.json'), JSON.stringify({ capturedAt: ts, rate_limits: { seven_day: { used_percentage: 72, resets_at: ts + 3 * 86400 } } }))
      const s = tracker.snapshot({})
      assert.strictEqual(s.source, 'live'); assert.strictEqual(s.session, null); assert.strictEqual(s.weekly.pct, 72)
      // five_hour coming back is honoured again
      fs.writeFileSync(path.join(home, '.relay', 'usage.json'), JSON.stringify({ capturedAt: ts, rate_limits: { five_hour: { used_percentage: 10, resets_at: ts + 3600 }, seven_day: { used_percentage: 72, resets_at: ts + 3 * 86400 } } }))
      const s2 = tracker.snapshot({})
      assert.strictEqual(s2.source, 'live'); assert.strictEqual(s2.session.pct, 10)
      fs.rmSync(path.join(home, '.relay'), { recursive: true, force: true })
    })
    check('statusline bridge: weekly-only prints no 5h; with five_hour prints both', () => {
      const run = rl => require('child_process').spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'relay-statusline.js')], {
        input: JSON.stringify({ rate_limits: rl }), encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home } }).stdout
      assert.strictEqual(run({ seven_day: { used_percentage: 72, resets_at: 1 } }), '7d 72%')
      assert.strictEqual(run({ five_hour: { used_percentage: 5, resets_at: 1 }, seven_day: { used_percentage: 72, resets_at: 1 } }), '5h 5% · 7d 72%')
      fs.rmSync(path.join(home, '.relay'), { recursive: true, force: true })
    })
    check('statusline bridge keeps independent slot readings and the shared latest reading', () => {
      const dir = path.join(home, '.relay')
      const read = file => JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'))
      const run = (config, pct) => {
        const env = { ...process.env, HOME: home, USERPROFILE: home }
        if (config) env.CLAUDE_CONFIG_DIR = config
        else delete env.CLAUDE_CONFIG_DIR
        const rate_limits = pct == null ? undefined : { seven_day: { used_percentage: pct, resets_at: 2000000000 } }
        const result = require('child_process').spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'relay-statusline.js')], {
          input: JSON.stringify({ rate_limits, session_id: 'private', model: { display_name: 'Example' } }), encoding: 'utf8', env })
        assert.strictEqual(result.status, 0)
        assert.strictEqual(result.stdout, rate_limits ? '7d ' + pct + '%  ·  Example' : 'Example')
        return rate_limits
      }
      try {
        const first = run(null, 0)
        const second = run('C:\\example\\.claude-b\\', 72)
        const a = read('usage.a.json')
        const b = read('usage.b.json')
        assert.deepStrictEqual(a.rate_limits, first)
        assert.deepStrictEqual(b.rate_limits, second)
        assert.deepStrictEqual(read('usage.json'), b)
        assert.ok(Number.isInteger(b.capturedAt))
        assert.deepStrictEqual(Object.keys(b).sort(), ['capturedAt', 'rate_limits', 'slot'])
        assert.strictEqual(b.slot, 'b')
        run('/home/example/.claude-b-backup', 33)
        assert.strictEqual(read('usage.json').slot, 'a')
        assert.deepStrictEqual(read('usage.b.json'), b)
        run('/home/example/.claude-b/', 41)
        assert.strictEqual(read('usage.b.json').rate_limits.seven_day.used_percentage, 41)
        run('/home/example/.claude-b/.', 42)
        const latest = read('usage.b.json')
        assert.strictEqual(latest.rate_limits.seven_day.used_percentage, 42)
        run('/home/example/.claude-b')
        assert.deepStrictEqual(read('usage.json'), latest)
        assert.deepStrictEqual(read('usage.b.json'), latest)
        run('/home/example/.CLAUDE-B', 43)
        assert.strictEqual(read('usage.json').slot, process.platform === 'win32' ? 'b' : 'a')

        // Failure to replace one destination must not block the other.
        const block = file => {
          fs.unlinkSync(path.join(dir, file))
          fs.mkdirSync(path.join(dir, file))
        }
        block('usage.b.json')
        run('.claude-b', 44)
        assert.strictEqual(read('usage.json').rate_limits.seven_day.used_percentage, 44)
        block('usage.json')
        run(null, 45)
        assert.strictEqual(read('usage.a.json').rate_limits.seven_day.used_percentage, 45)
        assert.ok(!fs.readdirSync(dir).some(file => file.endsWith('.tmp')))
      } finally { fs.rmSync(dir, { recursive: true, force: true }) }
    })
    check('collectTurns: a transcript that shrinks is read afresh', () => {
      fs.writeFileSync(file, turn(3, 'rewritten', 1) + '\n')
      const t = tracker.collectTurns(Date.now() - 3600e3).map(x => x.model)
      assert.deepStrictEqual(t, ['rewritten'])
    })
  } finally {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome
    if (prevProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevProfile
    delete require.cache[require.resolve('../src/tracker')]
    delete require.cache[require.resolve('../src/sessions')]
    try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
  }
}

// ── scheduler loop — the real scheduler.start on a virtual clock ──────────────
// `tasks` is the store; runDueTask is a fake run that stamps lastRunAt and re-arms like main.js.
// Returns [[minute, id], ...] for every run that actually started.
async function simLoop(tasks, settings, minutes, { onRun, defer } = {}) {
  const H0 = Date.parse('2026-10-02T00:00:00Z')
  let T = H0, tickFn = null
  const realNow = Date.now, realSI = global.setInterval, realCI = global.clearInterval
  Date.now = () => T
  global.setInterval = (f) => { tickFn = f; return 1 }
  global.clearInterval = () => {}
  const runs = []
  try {
    const stop = scheduler.start({
      intervalMs: 60e3,
      getState: () => ({ tasks: JSON.parse(JSON.stringify(tasks)), settings }),
      getTask: (id) => { const t = tasks.find(x => x.id === id); return t ? JSON.parse(JSON.stringify(t)) : null },
      runDueTask: async (snap) => {
        const t = tasks.find(x => x.id === snap.id)
        if (defer && defer(t)) return false
        t.lastRunAt = new Date(T).toISOString()
        runs.push([(T - H0) / 60e3, t.id])
        if (onRun) onRun(t, T)
        const s = t.schedule
        if (s.kind === 'repeat') s.at = scheduler.nextRepeat(s, new Date(T)).toISOString(); else t.status = 'succeeded'
      },
    })
    for (let m = 0; m < minutes; m++) { await tickFn(); T += 60e3 }
    stop()
  } finally { Date.now = realNow; global.setInterval = realSI; global.clearInterval = realCI }
  return runs
}
const AT0 = '2026-10-02T00:00:00.000Z'
const asyncChecks = []

check('reset after midnight uses the upcoming boundary, not tomorrow', () => {
  const reset = scheduler.nextSessionReset('22:00', new Date(2026, 6, 1, 1))
  assert.strictEqual(reset.getTime(), new Date(2026, 6, 1, 3).getTime())
})

checkAsync('loop: respect the Codex start made by a fallback earlier in this tick', async () => {
  const tasks = ['claude-sonnet','gpt-test'].map((model, i) =>
    ({ id: String(i), model, status: 'scheduled', schedule: { kind: 'once', at: AT0 } }))
  const runs = await simLoop(tasks, { codexGapHours: 1 }, 62, {
    onRun(t, now) { if (t.id === '0') t.lastCodexRunAt = new Date(now).toISOString() },
  })
  assert.deepStrictEqual(runs, [[0, '0'], [60, '1']])
})

checkAsync('loop: a pending edit to Codex gets the same pacing as a new Codex job', async () => {
  const tasks = ['gpt-test','claude-sonnet'].map((model, i) =>
    ({ id: String(i), model, status: 'scheduled', schedule: { kind: 'once', at: AT0 } }))
  const runs = await simLoop(tasks, {}, 5, { onRun() { tasks[1].model = 'gpt-test' } })
  assert.deepStrictEqual(runs, [[0, '0']])
})

checkAsync('loop: a held backlog does not block newly due work', async () => {
  const tasks = [0, 0, 1].map((m, i) => ({ id: String(i), status: 'scheduled',
    schedule: { kind: 'once', at: new Date(Date.parse(AT0) + m * 60000).toISOString() } }))
  const runs = await simLoop(tasks, { holdUntil: tasks[2].schedule.at }, 4)
  assert.deepStrictEqual(runs, [[1, '0'], [1, '2'], [2, '1']])
})

checkAsync('loop: a malformed next-run time cannot start after a mid-tick edit', async () => {
  const tasks = ['A','B'].map(id => ({ id, status: 'scheduled', schedule: { kind: 'once', at: AT0 } }))
  const runs = await simLoop(tasks, {}, 4, { onRun() { tasks[1].schedule.at = 'bad' } })
  assert.deepStrictEqual(runs, [[0, 'A']])
})

function checkAsync(name, fn) { asyncChecks.push([name, fn]) }

checkAsync('loop: a task cancelled while an earlier one runs does not start from the stale snapshot', async () => {
  const tasks = [
    { id: 'A', model: 'claude-sonnet-5-5', status: 'scheduled', schedule: { kind: 'once', at: AT0 } },
    { id: 'B', model: 'claude-sonnet-5-5', status: 'scheduled', schedule: { kind: 'once', at: AT0 } },
  ]
  const runs = await simLoop(tasks, {}, 3, { onRun: (t) => { if (t.id === 'A') tasks.find(x => x.id === 'B').status = 'cancelled' } })
  assert.deepStrictEqual(runs.map(r => r[1]), ['A'])
})

checkAsync('loop: an hourly Codex repeat does not starve an older Codex task behind it', async () => {
  const tasks = [ // store order is newest first: the hourly repeat sits ahead of the once task
    { id: 'A', model: 'gpt-6.1-sol', status: 'scheduled', schedule: { kind: 'repeat', at: AT0, n: 1, unit: 'hours' } },
    { id: 'B', model: 'gpt-6.1-sol', status: 'scheduled', schedule: { kind: 'once', at: AT0 } },
  ]
  const runs = await simLoop(tasks, {}, 30 * 60)
  assert.ok(runs.some(r => r[1] === 'B'), `B never ran: ${JSON.stringify(runs)}`)
  const codexStarts = runs.map(r => r[0])
  for (let i = 1; i < codexStarts.length; i++) assert.ok(codexStarts[i] - codexStarts[i - 1] >= 300, 'codex gap kept')
})

checkAsync('loop: a Codex task deferred by the cost guard does not take the Codex slot', async () => {
  const tasks = [
    { id: 'X', model: 'gpt-6.1-sol', status: 'scheduled', schedule: { kind: 'repeat', at: AT0, n: 1, unit: 'days' } },
    { id: 'Y', model: 'gpt-6.1-sol', status: 'scheduled', schedule: { kind: 'once', at: AT0 } },
  ]
  const runs = await simLoop(tasks, {}, 5, { defer: (t) => t.id === 'X' })
  assert.deepStrictEqual(runs.map(r => r[1]), ['Y'])
})

checkAsync('loop: a limit hit mid-tick holds the rest of the queue (no back-to-back fallbacks)', async () => {
  const settings = {}
  const tasks = [
    { id: 'C1', model: 'claude-sonnet-5-5', status: 'scheduled', schedule: { kind: 'once', at: AT0 } },
    { id: 'C2', model: 'claude-sonnet-5-5', status: 'scheduled', schedule: { kind: 'once', at: AT0 } },
  ]
  // Both due in the same tick. C1 hits the limit and holds the queue for 2h (as holdQueueUntil does in main.js)
  const runs = await simLoop(tasks, settings, 3 * 60, { onRun: (t, T) => { if (t.id === 'C1') settings.holdUntil = new Date(T + 2 * 3600e3).toISOString() } })
  assert.deepStrictEqual(runs.map(r => r[1]), ['C1', 'C2'])
  assert.ok(runs[1][0] >= 120, `C2 ran inside the hold at minute ${runs[1][0]}`)
})

checkAsync('loop: a Claude task that fell back to Codex counts toward the Codex gap', async () => {
  const tasks = [
    { id: 'CL', model: 'claude-sonnet-5-5', status: 'scheduled', schedule: { kind: 'once', at: AT0 } },
    { id: 'CX', model: 'gpt-6.1-sol', status: 'scheduled', schedule: { kind: 'once', at: '2026-10-02T00:00:01.000Z' } },
  ]
  const runs = await simLoop(tasks, {}, 6 * 60, { onRun: (t, T) => { if (t.id === 'CL') t.lastCodexRunAt = new Date(T).toISOString() } })
  const cx = runs.find(r => r[1] === 'CX')
  assert.ok(cx && cx[0] >= 300, `Codex task started ${cx && cx[0]} min after a fallback Codex run`)
})
check('codex gap: lastCodexStart counts a fallback Codex run on a Claude task', () => {
  assert.strictEqual(scheduler.lastCodexStart([{ model: 'claude-sonnet-5-5', lastRunAt: '2026-10-02T00:00:00.000Z', lastCodexRunAt: '2026-10-02T01:00:00.000Z' }]), Date.parse('2026-10-02T01:00:00.000Z'))
})

// ── exit paths — app.exit skips before-quit, so every app.exit must log and stop children first ──
check('exit paths: each app.exit( is preceded by startupLog, then app.relaunch, then stopAll()', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'main.js'), 'utf8')
  const exits = [...src.matchAll(/app\.exit\(/g)]
  assert.ok(exits.length >= 2, `expected the restart exits, found ${exits.length}`)
  for (const m of exits) {
    const before = src.slice(Math.max(0, m.index - 200), m.index)
    // relaunch before stopAll: if relaunch throws, Relay stays up with its scheduler still running (Astra)
    assert.ok(/startupLog\([\s\S]*app\.relaunch\(\)[\s\S]*stopAll\(\)/.test(before), `unguarded app.exit near: ${before.slice(-80)}`)
  }
  assert.ok(/app\.on\('before-quit', stopAll\)/.test(src), 'before-quit no longer calls stopAll')
})

// ── "Not logged in" retry + catch-up stagger (Oracle 13834; 26 Oct: every run after a limit hold failed this way) ──
{
  const { isNotLoggedIn } = require('../src/executor')
  // the CLI's whole output from a 26 Oct run, as the log shows it
  const out = '## Context (persistent across runs)\nTask dir: x\n\nNot logged in · Please run /login\n'
  check('login: the CLI message is recognised', () => assert.strictEqual(isNotLoggedIn(out), true))
  check('login: a limit stop is not a login failure', () => assert.strictEqual(isNotLoggedIn("You've hit your weekly limit · resets Oct 26, 1pm"), false))
  check('login: ordinary output is not', () => assert.strictEqual(isNotLoggedIn('Done. Logged the result.'), false))
  check('login: main.js retries ONCE after LOGIN_RETRY_MS, Claude runs only', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'main.js'), 'utf8')
    assert.ok(/const LOGIN_RETRY_MS = 60000/.test(src), 'retry delay is not 60 s')
    const block = src.slice(src.indexOf('res.notLoggedIn'), src.indexOf('res.notLoggedIn') + 500)
    assert.ok(/!codexTask && res\.status === 'failed' && res\.notLoggedIn/.test(src), 'retry guard changed')
    assert.strictEqual((block.match(/executor\.runTask\(/g) || []).length, 1, 'exactly one retry run')
    assert.ok(/setTimeout\(r, LOGIN_RETRY_MS\)/.test(block), 'retry does not wait')
    assert.ok(block.indexOf('LOGIN_RETRY_MS') < block.indexOf('store.getTask'), 'the cancel check must come after the wait')
    assert.ok(/still\.status !== 'cancelled'\) res = await executor\.runTask/.test(block), 'a cancelled or deleted task is not retried')
  })
  const { catchUpHeld, CATCHUP_GAP_MS } = scheduler
  const rel = Date.parse('2026-10-26T02:00:00Z'), M = 60000
  check('catch-up: the first overdue run after a hold starts at once', () => assert.strictEqual(catchUpHeld(rel - 5 * M, rel, 0, rel), false))
  check('catch-up: the next overdue run waits a minute', () => assert.strictEqual(catchUpHeld(rel - 4 * M, rel, rel, rel + 10000), true))
  check('catch-up: and goes once the minute is up', () => assert.strictEqual(catchUpHeld(rel - 4 * M, rel, rel, rel + CATCHUP_GAP_MS), false))
  check('catch-up: a task due after the release is not held', () => assert.strictEqual(catchUpHeld(rel + M, rel, rel + 30000, rel + 2 * M - 1), false))
  check('catch-up: no hold yet, nothing held', () => assert.strictEqual(catchUpHeld(rel - M, 0, 0, rel), false))
}

// ── relay pause / resume (CLI) ────────────────────────────────────────────────
{
  const cli = require('../scripts/relay.js')
  const now = new Date('2026-10-31T09:00:00Z')
  for (const s of [{ n: 1, unit: 'days', at: '2026-10-20T21:30:00Z' }, { n: 30, unit: 'minutes', at: '2026-08-01T00:05:00Z' },
    { n: 4, unit: 'hours', at: '2026-10-30T23:00:00Z' }, { n: 1, unit: 'weeks', at: '2026-09-06T00:00:00Z' }]) {
    check(`pause: the CLI's nextRepeat matches the scheduler's (${s.n} ${s.unit})`, () =>
      assert.strictEqual(cli.nextRepeat(s, now).toISOString(), scheduler.nextRepeat(s, now).toISOString()))
  }
  check('run now: a one-off copy fires now and the repeat keeps its slot', () => {
    const t = { id: 'a1', title: 'IG daily', prompt: 'p', mode: 'fresh', sessionId: null, projectPath: 'C:/x', model: 'm', effort: 'low',
      sessionPolicy: 'rolling:7d', rollSessionId: 'r', lastRunAt: 'x', status: 'scheduled', schedule: { kind: 'repeat', n: 1, unit: 'days', at: '2026-11-27T07:00:00Z' } }
    const before = JSON.stringify(t), c = cli.runNowCopy(t, now)
    assert.strictEqual(JSON.stringify(t), before, 'the original is untouched')
    assert.notStrictEqual(c.id, t.id)
    assert.deepStrictEqual(c.schedule, { kind: 'once', at: now.toISOString() })
    assert.strictEqual(c.status, 'scheduled'); assert.strictEqual(c.sessionPolicy, 'ephemeral'); assert.strictEqual(c.title, 'IG daily (run now)')
    assert.ok(!('rollSessionId' in c) && !('lastRunAt' in c), 'no run state carried over')
  })
  check('run now: a resume task keeps its session and policy', () => {
    const c = cli.runNowCopy({ id: 'b', title: 't', mode: 'resume-full', sessionId: 's1', sessionPolicy: 'keep', schedule: { kind: 'once', at: 'x' } }, now)
    assert.strictEqual(c.sessionId, 's1'); assert.strictEqual(c.sessionPolicy, 'keep')
  })
  check('pause: a scheduled task pauses', () => {
    const t = { status: 'scheduled' }
    assert.strictEqual(cli.setPaused(t, true, now), null); assert.strictEqual(t.status, 'paused')
  })
  check('pause: a running or finished task is left alone', () => {
    for (const status of ['running', 'succeeded', 'cancelled', 'paused']) {
      const t = { status }; assert.ok(cli.setPaused(t, true, now)); assert.strictEqual(t.status, status)
    }
  })
  check('resume: a repeat whose slot passed moves to its next slot, never a catch-up', () => {
    const t = { status: 'paused', schedule: { kind: 'repeat', n: 1, unit: 'days', at: '2026-10-25T21:30:00Z' } }
    assert.strictEqual(cli.setPaused(t, false, now), null)
    assert.strictEqual(t.status, 'scheduled'); assert.strictEqual(t.schedule.at, '2026-10-31T21:30:00.000Z')
    assert.ok(scheduler.dueTime(t, {}) > now.getTime())
  })
  check('resume: a one-off keeps its time; a future repeat keeps its slot', () => {
    const once = { status: 'paused', schedule: { kind: 'once', at: '2026-10-30T00:00:00Z' } }
    cli.setPaused(once, false, now); assert.strictEqual(once.schedule.at, '2026-10-30T00:00:00Z')
    const rep = { status: 'paused', schedule: { kind: 'repeat', n: 1, unit: 'days', at: '2026-11-01T00:00:00Z' } }
    cli.setPaused(rep, false, now); assert.strictEqual(rep.schedule.at, '2026-11-01T00:00:00Z')
  })
  check('resume: only a paused task resumes', () => {
    const t = { status: 'cancelled' }; assert.ok(cli.setPaused(t, false, now)); assert.strictEqual(t.status, 'cancelled')
  })
}

// ── rolling sessions — a job whose brief changed must not work from memory ─────
{
  const fs = require('fs'), os = require('os'), path = require('path')
  const hygiene = require('../src/session-hygiene')
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-brief-')), 'tasks')
  fs.mkdirSync(dir)
  const brief = path.join(dir, 'digest.md'), now = Date.now()
  fs.writeFileSync(brief, 'x')
  const edited = ms => fs.utimesSync(brief, ms / 1000, ms / 1000)
  const task = { mode: 'fresh', sessionPolicy: 'rolling:7d', rollSessionId: 's1', rollSessionStartedAt: now - DAY,
    prompt: `Read ${brief.replace(/\\/g, '/')} and follow it exactly.` }
  const mode = t => hygiene.beforeRun(t).mode
  check('rolling: brief older than the session resumes it', () => { edited(now - 2 * DAY); assert.strictEqual(mode(task), 'resume-full') })
  check('rolling: brief edited since the session began starts fresh', () => { edited(now - DAY / 2); assert.strictEqual(mode(task), 'fresh') })
  check('rolling: a backslash path counts too', () => assert.strictEqual(mode({ ...task, prompt: `Run ${brief} exactly. Read only.` }), 'fresh'))
  check('rolling: missing brief or none named still resumes', () => {
    assert.strictEqual(mode({ ...task, prompt: 'Read C:/nowhere/tasks/gone.md' }), 'resume-full')
    assert.strictEqual(mode({ ...task, prompt: 'Post the pin' }), 'resume-full')
  })
  check('rolling: a brief edited during the first run is newer than its session', () => {
    const t = { ...task, rollSessionId: null, lastRunAt: new Date(now - 60000).toISOString() }
    const next = { ...t, ...hygiene.afterRun(t, { status: 'succeeded', resultSessionId: 's2' }) }
    edited(now - 30000); assert.strictEqual(mode(next), 'fresh')
    edited(now - 90000); assert.strictEqual(mode(next), 'resume-full')
  })
}

// ── report ────────────────────────────────────────────────────────────────────
;(async () => {
  for (const [name, fn] of asyncChecks) {
    try { await fn(); pass++ } catch (e) { fail++; fails.push(`  ✗ ${name}\n      ${e.message}`) }
  }
  console.log(`\nrelay tests: ${pass} passed, ${fail} failed`)
  if (fail) { console.log('\nFAILURES:\n' + fails.join('\n')); process.exit(1) }
  console.log('✓ all load-bearing + security logic verified\n')
})()
