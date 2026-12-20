'use strict'
/* Relay renderer — vanilla JS talking to the main process over window.relay (preload bridge). */

const listEl = document.getElementById('list')
const modalHost = document.getElementById('modalHost')
const modalEl = document.getElementById('modal')

let TASKS = []
let SETTINGS = {}
let USAGE_API = null

// ── helpers ───────────────────────────────────────────────────────────────
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
}
function fmtWhen(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  if (isNaN(d)) return iso
  const now = new Date()
  const sameDay = d.toDateString() === now.toDateString()
  const t = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  return sameDay ? `today ${t}` : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${t}`
}
function modeText(t) {
  if (t.mode === 'fresh') return 'fresh session'
  if (t.mode === 'resume-full') return 'resume (full)'
  return t.mode || '—'
}

function fmtTok(n) {
  n = Number(n) || 0
  if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + 'M'
  if (n >= 1e3) return (n / 1e3).toFixed(0) + 'k'
  return String(n)
}
function fmtCountdown(toMs) {
  const ms = toMs - Date.now()
  if (ms <= 0) return 'now'
  const d = Math.floor(ms / 86400e3)
  const h = Math.floor((ms % 86400e3) / 3600e3)
  const m = Math.floor((ms % 3600e3) / 60000)
  if (d > 0) return `${d}d ${h}h ${m}m`
  return h > 0 ? `${h}h ${m}m` : `${m}m`
}
function barClass(pct) {
  if (pct == null) return 'none'
  if (pct >= 85) return 'high'
  if (pct >= 60) return 'warn'
  return 'ok'
}

// ── model + effort data ───────────────────────────────────────────────────────
// Empty id = no --model flag at all, so the Claude CLI picks — and that pick changes
// without warning between CLI releases. Don't label it with a model name.
// Opus + Fable are capped at high (Patrick, 2026-09-26) — src/executor.js effortPolicy enforces it.
const MODELS = [
  { id: '',                          label: 'Default · no --model (CLI decides)', group: null, effort: ['low','medium','high','max'] },
  { id: 'claude-opus-5-5',            label: 'Opus 5.5',                  group: 'Current', effort: ['low','medium','high'], def: 'medium' },
  { id: 'claude-sonnet-5-5',          label: 'Sonnet 5.5',                group: 'Current', effort: ['low','medium','high','xhigh','max'] },
  { id: 'claude-haiku-4-5-20251001',  label: 'Haiku 4.5',                 group: 'Current', effort: null },
  { id: 'claude-fable-5-1',           label: 'Fable 5.1 (Max plan only)', group: 'Max plan', effort: ['low','medium','high'] },
  { id: 'claude-fable-5',             label: 'Fable 5 (Max plan only)',   group: 'Max plan', effort: ['low','medium','high'] },
  { id: 'gpt-6.1-sol',                label: 'GPT-6.1 Sol',               group: 'Codex (OpenAI)', effort: ['low','medium','high','xhigh','max','ultra'] },
  { id: 'gpt-6-astra',                label: 'GPT-6 Astra',               group: 'Codex (OpenAI)', effort: ['low','medium','high','xhigh','max','ultra'] },
  { id: 'gpt-6-sol',                  label: 'GPT-6 Sol',                 group: 'Codex (OpenAI)', effort: ['low','medium','high','xhigh','max','ultra'] },
  { id: 'gpt-6-luna',                 label: 'GPT-6 Luna',                group: 'Codex (OpenAI)', effort: ['low','medium','high','xhigh','max'] },
  { id: 'gpt-5.6-sol',                label: 'GPT-5.6 Sol',               group: 'Codex (OpenAI)', effort: ['low','medium','high','xhigh','max','ultra'] },
  { id: 'gpt-5.6-terra',              label: 'GPT-5.6 Terra',             group: 'Codex (OpenAI)', effort: ['low','medium','high','xhigh','max','ultra'] },
  { id: 'gpt-5.6-luna',               label: 'GPT-5.6 Luna',              group: 'Codex (OpenAI)', effort: ['low','medium','high','xhigh','max'] },
  { id: 'gpt-5.5',                    label: 'GPT-5.5',                   group: 'Codex (OpenAI)', effort: ['low','medium','high','xhigh'] },
  { id: 'claude-opus-5',              label: 'Opus 5',                    group: 'Legacy', effort: ['low','medium','high'] },
  { id: 'claude-sonnet-5',            label: 'Sonnet 5',                  group: 'Legacy', effort: ['low','medium','high','xhigh','max'] },
  { id: 'claude-opus-4-8',           label: 'Opus 4.8',              group: 'Legacy',  effort: ['low','medium','high'] },
  { id: 'claude-opus-4-7',           label: 'Opus 4.7',              group: 'Legacy',  effort: ['low','medium','high'] },
  { id: 'claude-opus-4-6',           label: 'Opus 4.6',              group: 'Legacy',  effort: ['low','medium','high'] },
  { id: 'claude-sonnet-4-6',         label: 'Sonnet 4.6',            group: 'Legacy',  effort: ['low','medium','high','max'] },
  { id: 'claude-sonnet-4-5-20250929',label: 'Sonnet 4.5',            group: 'Legacy',  effort: ['low','medium','high','max'] },
]
const MODEL_GROUPS = ['Current', 'Max plan', 'Codex (OpenAI)', 'Legacy']
const EFFORT_LABELS = { low: 'Low — fastest & cheapest', medium: 'Medium', high: 'High (default)', xhigh: 'xHigh — agentic / coding', max: 'Max — highest capability', ultra: 'Ultra — Codex only' }

function savedOption(value) {
  return '<option selected value="'+esc(value)+'">'+esc(value)+' (saved)</option>'
}
function modelOptsHtml(selectedId) {
  let h = `<option value=""${!selectedId ? ' selected' : ''}>${esc(MODELS[0].label)}</option>`
  if (selectedId && !MODELS.some(m=>m.id===selectedId)) h += savedOption(selectedId)
  for (const g of MODEL_GROUPS) {
    h += `<optgroup label="${g}">`
    for (const m of MODELS.filter(m => m.group === g))
      h += `<option value="${esc(m.id)}"${selectedId === m.id ? ' selected' : ''}>${esc(m.label)}</option>`
    h += '</optgroup>'
  }
  return h
}
// Limit-fallback pickers: Claude models only, or Codex models only (no "Default" — must be explicit).
function providerOptsHtml(codex, selectedId) {
  const options = MODELS.filter(m => m.id && (m.group === 'Codex (OpenAI)') === codex)
  return (selectedId && !options.some(m=>m.id===selectedId) ? savedOption(selectedId) : '') + options
    .map(m => `<option value="${esc(m.id)}"${selectedId === m.id ? ' selected' : ''}>${esc(m.label)}</option>`).join('')
}
function effortOptsHtml(modelId, selectedEffort) {
  const m = MODELS.find(m => m.id === modelId) || MODELS[0]
  if (!m.effort) return '<option value="">N/A</option>'
  let h = `<option value=""${!selectedEffort ? ' selected' : ''}>Default${m.def ? ` (${m.def})` : ''}</option>`
  if (selectedEffort && !m.effort.includes(selectedEffort)) h += savedOption(selectedEffort)
  for (const e of ['low','medium','high','xhigh','max','ultra']) {
    const avail = m.effort.includes(e)
    h += `<option value="${e}"${avail && selectedEffort === e ? ' selected' : ''}${!avail ? ' disabled' : ''}>${esc(EFFORT_LABELS[e])}</option>`
  }
  return h
}
function syncEffortSelect(effortSel, modelId) {
  const m = MODELS.find(m => m.id === modelId) || MODELS[0]
  effortSel.disabled = !m.effort
  const cur = effortSel.value
  effortSel.innerHTML = effortOptsHtml(modelId, m.effort?.includes(cur) ? cur : '')
}

// ── usage panel ──────────────────────────────────────────────────────────────
const usageEl = document.getElementById('usage')

function fmtAge(sec) {
  sec = Number(sec) || 0
  if (sec < 60) return `${Math.round(sec)}s`
  if (sec < 3600) return `${Math.round(sec / 60)}m`
  return `${Math.round(sec / 3600)}h`
}

function gaugeHtml(label, sub, g, opts = {}) {
  const pct = g.pct
  const overPct = Math.max(0, (g.pct || 0) - 100)
  const fillW = Math.min(pct != null ? pct : 0, 100)
  let valTxt
  if (g.used != null && g.limit > 0) valTxt = `${fmtTok(g.used)} / ${fmtTok(g.limit)} <span class="gauge-pct">${pct}%</span>`
  else if (pct != null) valTxt = `<span class="gauge-pct">${pct}%</span>`
  else valTxt = `${fmtTok(g.used || 0)} <span style="color:var(--muted)">load</span>`
  if (overPct > 0) valTxt += ` <span style="color:#9f6ef5">· ${overPct}% extended</span>`
  let reset = ''
  if (opts.resetsAt) reset = `<span class="gauge-reset">resets in <b>${fmtCountdown(opts.resetsAt)}</b> · ${new Date(opts.resetsAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>`
  else if (opts.rolling) reset = `<span class="gauge-reset">rolling ${esc(sub)}</span>`
  const capture = opts.captureSession
    ? `<button class="btn tiny" data-cap-session="${esc(opts.captureSession)}" ${opts.resetsAt ? `data-cap-reset="${esc(new Date(opts.resetsAt).toISOString())}"` : ''}>Resume at reset</button>`
    : ''
  const barFill = overPct > 0
    ? `<div class="bar-fill ${barClass(pct)}" style="flex:${fillW}"></div><div class="bar-fill over" style="flex:${overPct}"></div>`
    : `<div class="bar-fill ${barClass(pct)}" style="width:${fillW}%"></div>`
  return `<div class="gauge">
    <div class="gauge-head">
      <span class="gauge-label">${esc(label)}<span class="sub">${esc(sub)}</span></span>
      <span class="gauge-val">${valTxt}</span>
    </div>
    <div class="bar">${barFill}</div>
    <div class="gauge-foot">${reset || '<span></span>'}${capture}</div>
  </div>`
}

async function refreshUsage() {
  // Try the authoritative Claude API first (exact server-side numbers).
  // Fall back to the statusLine snapshot if not logged in or the call fails.
  const api = await window.relay.claudeUsage().catch(() => null)
  USAGE_API = api && !api.error ? api : null

  if (api && !api.error) {
    let html = `<div class="usage-grid">`
    if (api.sessionPct != null) html += gaugeHtml('Session', '5h window', { pct: api.sessionPct }, { resetsAt: api.sessionResetsAt }) // no 5h window → no gauge
    html += gaugeHtml('Weekly', '7d', { pct: api.weeklyPct }, { resetsAt: api.weeklyResetsAt, rolling: !api.weeklyResetsAt })
    html += `</div>`
    html += '<div class="usage-cap"><span>Claude · Live</span> <button class="btn tiny" id="claude-logout-btn">Log out</button></div>'
    usageEl.innerHTML = html
    document.getElementById('claude-logout-btn').addEventListener('click', async () => {
      await window.relay.claudeLogout()
      refreshUsage()
    })
    return
  }

  if (api && api.error === 'not_logged_in') {
    usageEl.innerHTML = `<div class="usage-cap">
      <span style="color:var(--amber)">⚠ Not connected to Claude</span> —
      <button class="btn tiny" id="claude-login-btn">Log in to Claude</button>
      to show exact usage. Tasks still run — only the usage bars are affected.
    </div>`
    document.getElementById('claude-login-btn').addEventListener('click', async () => {
      await window.relay.claudeLogin()
      setTimeout(refreshUsage, 3000)
    })
    return
  }

  // Fallback: statusLine snapshot
  let snap
  try { snap = await window.relay.usage() } catch { snap = null }
  if (!snap || snap.error) { usageEl.innerHTML = snap && snap.error ? `<div class="usage-err">usage: ${esc(snap.error)}</div>` : ''; return }
  const s = snap.session, w = snap.weekly, o = snap.weeklyOpus
  const live = snap.source === 'live'
  let html = `<div class="usage-grid">`
  if (s) html += gaugeHtml('Session', `${s.windowHours}h window`, s, {
    resetsAt: s.active ? s.resetsAt : null,
    rolling: !s.resetsAt,
    captureSession: s.active && s.sessionId ? s.sessionId : null,
  })
  html += gaugeHtml('Weekly', `${w.windowDays}d`, w, { resetsAt: w.resetsAt || null, rolling: !w.resetsAt })
  if (o && o.pct != null && o.limit > 0) html += gaugeHtml('Weekly · Opus', '7d', o, { rolling: true })
  html += `</div>`
  if (live) {
    html += `<div class="usage-cap"><span style="color:var(--green)">● Live</span> from Claude Code statusLine · updated ${fmtAge(snap.ageSec)} ago</div>`
  } else {
    const ll = snap.lastLive ? ` · last live: ${snap.lastLive.session != null ? `5h ${snap.lastLive.session}% / ` : ''}7d ${snap.lastLive.weekly}% (${fmtAge(snap.lastLive.ageSec)} ago)` : ''
    html += `<div class="usage-cap">Estimate (transcript) — set up the statusLine bridge for live %. Limits calibratable in Settings.${esc(ll)}</div>`
  }
  usageEl.innerHTML = html
}

usageEl.addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-cap-session]')
  if (!btn) return
  await window.relay.captureSession({
    sessionId: btn.dataset.capSession,
    resetsAt: btn.dataset.capReset || null,
    prompt: 'continue',
  })
  await refresh()
})

// ── data ──────────────────────────────────────────────────────────────────
// Dashboard state stays in this window. No task prompts or filters in storage.
const search = document.getElementById('search')
const provider = document.getElementById('provider')
const nav = document.getElementById('views')
const expanded = new Set()
const busy = new Set()
const isCodex = model => /^(gpt-|codex-|o\d)/i.test(model || '')
const active = t => ['running','scheduled','paused'].includes(t.status)
const repeating = t => t.schedule?.kind === 'repeat'
const outcome = t => t.lastOutcome || (t.lastExitCode != null ? (t.lastExitCode === 0 ? 'succeeded' : 'failed') : '')
const attention = t => ['failed','stopped','interrupted'].includes(t.status) ||
  (t.status === 'scheduled' && (!Number.isFinite(Date.parse(t.schedule?.at)) ||
    (repeating(t) && ['failed','stopped','interrupted'].includes(outcome(t)))))
const views = [
  ['Schedule', active, 'M3 5h18v16H3zM3 10h18M8 3v4m8-4v4'],
  ['Recurring', t => repeating(t) && active(t), 'M17 2l4 4-4 4M21 6H7a4 4 0 0 0-4 4m4 12-4-4 4-4m-4 4h14a4 4 0 0 0 4-4'],
  ['Running', t => t.status === 'running', 'M3 12h4l3-9 4 18 3-9h4'],
  ['Attention', attention, 'M12 3 2 20h20L12 3zm0 6v4m0 3v.2'],
  ['Paused', t => t.status === 'paused', 'M7 5h3v14H7zM14 5h3v14h-3z'],
  ['History', t => !active(t), 'M3 12a9 9 0 1 0 3-6L3 9m0-6v6h6m3-2v6l3 2'],
  ['All tasks', () => true, 'M4 6h16M4 12h16M4 18h16']
]
let view = 0, generation = 0, codexReady = 0
const icon = d => '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="'+d+'"/></svg>'
nav.innerHTML = views.map(([name,,d],i) =>
  '<button data-view="'+i+'">'+icon(d)+name+'<span></span></button>').join('')
nav.addEventListener('click',e=>{
  const button = e.target.closest('[data-view]')
  if (!button) return
  view = Number(button.dataset.view)
  listEl.scrollTop = 0
  render()
})
search.addEventListener('input',render)
provider.addEventListener('change',render)
async function refresh() {
  const token = ++generation
  const [tasks,settings] = await Promise.all([window.relay.list(),window.relay.getSettings()])
  if (token !== generation) return
  SETTINGS = settings
  const rank = t => ({running:0,scheduled:1,paused:2})[t.status] ?? 3
  const time = t => active(t) ? Date.parse(t.schedule?.at) || 0 : -(Date.parse(t.lastRunAt || t.createdAt) || 0)
  TASKS = tasks.sort((a,b)=>rank(a)-rank(b) || time(a)-time(b))
  const last = tasks.reduce((ms,t)=>Math.max(ms,Date.parse(t.lastCodexRunAt)||0,
    isCodex(t.model) ? Date.parse(t.lastRunAt)||0 : 0),0)
  codexReady = last + (settings.codexGapHours ?? 5)*3600000
  render()
}
function render() {
  const term = search.value.trim().toLowerCase()
  const matches = TASKS.filter(t => (!provider.value || (isCodex(t.model) ? 'codex' : 'claude') === provider.value)
    && (!term || [t.title,t.projectPath,t.model,t.id,t.prompt].some(s=>String(s || '').toLowerCase().includes(term))))
  nav.querySelectorAll('button').forEach((b,i)=>{
    b.setAttribute('aria-pressed',String(i===view))
    b.querySelector('span').textContent = matches.filter(views[i][1]).length
  })
  const rows = matches.filter(views[view][1])
  const held = Date.parse(SETTINGS.holdUntil)>Date.now()
  const banner = document.getElementById('queueNotice')
  banner.hidden = !held
  banner.textContent = held ? 'Usage limit · Scheduled runs on hold until '+fmtWhen(SETTINGS.holdUntil) : ''
  document.getElementById('viewTitle').textContent = views[view][0]
  const empty = !TASKS.length ? 'Schedule your first task' : 'No tasks in this view'
  const hint = !TASKS.length ? 'Use New task to run a prompt once or on a schedule.' :
    (provider.value || term ? 'Try clearing your filters or selecting All tasks.' : 'Select All tasks to see the full queue.')
  const focus = document.activeElement
  const focusedId = focus?.closest('.task')?.dataset.id
  const html = rows.map(taskRow).join('') || '<div class="empty"><h2>'+empty+'</h2>'+hint+'</div>'
  if (listEl.innerHTML !== html) {
    listEl.innerHTML = html
    if (focusedId) Array.from(listEl.querySelectorAll('button')).find(b =>
      b.closest('.task').dataset.id === focusedId && b.dataset.action === focus.dataset.action)?.focus({preventScroll:true})
  }
}
function cadence(s) {
  if (s.kind === 'at-next-reset') return 'Claude reset'
  if (s.kind !== 'repeat') return 'One time'
  return s.n > 1 ? 'Every '+s.n+' '+s.unit : ({minutes:'Every minute',hours:'Hourly',days:'Daily',weeks:'Weekly'})[s.unit] || 'Repeating'
}
function taskRow(t) {
  const s = t.schedule || {}, running = t.status === 'running', paused = t.status === 'paused'
  const scheduled = t.status === 'scheduled', codex = isCodex(t.model), open = expanded.has(t.id)
  const due = Date.parse(s.at)
  const waiting = scheduled && due <= Date.now()
  const status = waiting ? 'waiting' : t.status
  const last = outcome(t)
  const folder = (t.projectPath || '').split(/[\\/]/).filter(Boolean).pop()
  const model = MODELS.find(m=>m.id===t.model)?.label || t.model || 'CLI default'
  const detail = [model,t.effort,folder,t.chrome ? 'Chrome' : '',t.recovery === 'agent' ? 'Agent recovery' : ''].filter(Boolean)
  const label = running ? 'Started' : paused ? 'Paused' : scheduled ? cadence(s) : 'Last run'
  const when = running || !active(t) ? (fmtWhen(t.lastRunAt) || 'No runs') : fmtWhen(s.at) || 'Check schedule'
  const result = active(t) && !running ? (last ? 'Last run '+last : 'No result yet') : (t.lastExitCode != null && !running ? 'Exit '+t.lastExitCode : '')
  const reason = t.lastIssue === 'missing-session' ? 'Conversation unavailable. Choose another session or explicitly start fresh.' :
    t.lastIssue === 'busy-session' ? 'Skipped because this conversation was active.' :
    t.lastIssue === 'execution-error' ? 'Run failed. Check the project folder and CLI configuration.' :
    t.lastIssue === 'late' ? 'Skipped the late run. The next slot stays on schedule.' :
    scheduled && !Number.isFinite(due) ? 'Edit this task to choose a valid start time.' :
    scheduled && codex && codexReady > Math.max(due,Date.now()) ? 'Codex spacing until '+fmtWhen(new Date(codexReady)) :
    waiting && !(Date.parse(SETTINGS.holdUntil)>Date.now()) ? 'Due · awaiting scheduler checks' : ''
  const btn = (action,text) => '<button class="btn tiny '+(action==='delete'?'danger':'')+'" data-action="'+action+'">'+text+'</button>'
  const more = [!running && !paused ? btn('run',repeating(t)?'Queue extra run':'Run now'):'',
    scheduled && repeating(t) ? btn('skip','Skip next'):'',
    ['failed','stopped','interrupted'].includes(t.status) && !codex ? btn('resume','Resume at reset'):'',
    !active(t) && t.status!=='succeeded' ? btn('retry','Re-arm'):'',
    !running ? btn('edit','Edit'):'', scheduled ? btn('cancel','Cancel'):'',btn('delete','Delete')].join('')
  const info = [modeText(t), t.projectPath, t.id, t.noFallback ? 'Provider locked':'',
    t.recovery === 'agent' ? 'Agent handles recovery':'Recovery follows settings',
    t.lastFallbackModel && 'Fallback '+t.lastFallbackModel, t.resetHint && 'Reset '+t.resetHint].filter(Boolean).join(' · ')
  const runs = (t.history || []).map(h=>'<li><time>'+esc(fmtWhen(h.at))+'</time><b class="'+esc(h.outcome)+'">'+esc(h.outcome)+'</b>'+esc(h.model || 'CLI default')+'</li>').join('')
  return `<article class="task" data-id="${esc(t.id)}">
    <div class="summary">
      <button class="task-main" data-action="expand" aria-expanded="${open}">
        <span class="task-title">${icon('M9 6l6 6-6 6')}<strong>${esc(t.title || t.prompt || 'Untitled task')}</strong></span>
        <span class="task-meta"><b class="${codex?'codex':'claude'}">${codex?'Codex':'Claude'}</b> ${esc(detail.join(' · '))}</span>
      </button>
      <div class="timing"><b>${esc(when)}</b><small>${esc(label)}</small></div>
      <div class="state"><span class="pill ${esc(status)}">${esc(status)}</span><small class="${esc(last)}">${esc(result)}</small></div>
      <div class="shortcuts">${scheduled ? btn('pause','Pause') : paused ? btn('unpause','Resume') : running ? btn('cancel','Stop') : btn('edit','Edit')}${t.lastLogPath ? btn('log','Log') : ''}</div>
    </div>
    ${reason?'<div class="reason">'+esc(reason)+'</div>':''}
    ${open ? `<section class="details"><div class="task-actions">${more}</div>
      <p>${esc(info)}</p><div class="task-prompt">${esc(t.prompt)}</div>
      ${runs ? '<h3>Recent runs</h3><ol>'+runs+'</ol>':''}</section>`:''}
  </article>`
}
async function handleTaskAction(id, action) {
  const t = TASKS.find(x=>x.id===id)
  if (!t || busy.has(id)) return
  if (action === 'expand') {
    if (expanded.has(id)) expanded.delete(id)
    else expanded.add(id)
    render()
    return
  }
  if (action === 'edit') { if (t.status!=='running') await openTaskModal(t); return }
  if (action === 'log') return openLog(t.title,await window.relay.getLog(t.lastLogPath))
  const ask = { delete:'Delete this task and stop any active run?', skip:'Skip this occurrence and keep the following schedule?',
    cancel:t.status==='running'?'Stop this run and cancel its schedule?':'Cancel this schedule?',
    run:repeating(t)?'Queue a one-off copy? The recurring schedule will stay in place.':'Run now, bypassing the queue hold and usage guard?',
    resume:'Queue a continuation at the Claude reset? This can put other scheduled tasks on hold.' }
  if (ask[action] && !confirm(ask[action])) return
  const api = window.relay
  const op = { retry:api.retry,run:api.runNow,cancel:api.cancel,resume:api.resumeAtReset,delete:api.remove,
    pause:()=>api.setPaused(id,true), unpause:()=>api.setPaused(id,false), skip:()=>api.skipNext(id,t.schedule.at) }[action]
  if (!op) return
  busy.add(id)
  try {
    const result = await op(id)
    if (result?.error) alert(result.error)
  } catch(e) { alert(e.message) }
  finally { busy.delete(id); await refresh() }
}
listEl.addEventListener('click',e=>{
  const btn = e.target.closest('button[data-action]')
  if (btn) handleTaskAction(btn.closest('.task').dataset.id,btn.dataset.action)
})


document.addEventListener('contextmenu', (e) => {
  window.__ctxTaskId = e.target.closest('[data-id]')?.dataset.id ?? null
})

window.relay.onCtxAction(handleTaskAction)

// ── modal plumbing ──────────────────────────────────────────────────────────
function openModal(html) { modalEl.innerHTML = html; modalHost.hidden = false }
function closeModal() { modalHost.hidden = true; modalEl.innerHTML = '' }
modalHost.addEventListener('click', (e) => { if (e.target.dataset.close !== undefined) closeModal() })
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !modalHost.hidden) closeModal() })

// ── session list HTML (shared by new + edit modals) ─────────────────────────
function sessionListHtml(sessions, pickedId) {
  if (!sessions.length) return `<div class="session-item">No Claude Code sessions found in ~/.claude/projects</div>`
  return sessions.map(s => {
    const proj = s.cwd || s.project || s.sessionId.slice(0, 8)
    const branchBadge = s.branch ? `<span class="si-branch">${esc(s.branch)}</span>` : ''
    const liveBadge = s.active ? `<span class="si-live">● live</span>` : ''
    // Lead with the ai-title — the same name Claude Code's own /resume list shows —
    // so picking a session here matches what the user sees everywhere else. The slug
    // codename demotes to a badge (still handy for telling similar sessions apart).
    const name = s.title || s.slug || s.sessionId.slice(0, 8)
    const slugBadge = s.title && s.slug ? `<span class="si-branch">${esc(s.slug)}</span>` : ''
    return `<div class="session-item${s.active ? ' active' : ''}${s.sessionId === pickedId ? ' on' : ''}" data-sid="${esc(s.sessionId)}" data-cwd="${esc(s.cwd || '')}">
      <div class="si-top">${liveBadge}<span class="si-slug">${esc(name)}</span>${slugBadge}${branchBadge}<span class="si-age">${esc(fmtWhen(new Date(s.modified).toISOString()))}</span></div>
      <div class="si-path">${esc(proj)}</div>
      <div class="si-preview">${esc(s.preview || '(no messages found)')}</div>
    </div>`
  }).join('')
}

// ── new / edit task (one modal; pass a task to edit, omit to create) ─────────
document.getElementById('newBtn').addEventListener('click', () => openTaskModal())

async function openTaskModal(task = null) {
  const editing = !!task
  const sessions = await window.relay.listSessions()
  let mode = (task && task.mode) || 'fresh'
  let scheduleKind = task?.schedule?.kind || 'repeat'
  let pickedSession = task && !isCodex(task.model) ? task.sessionId : null
  let taskModel = editing ? (task.model || '') : (SETTINGS.defaultModel || '')
  let taskEffort = editing ? (task.effort || '') : (SETTINGS.defaultEffort || '')

  const start = new Date(task?.schedule?.at || Date.now()+3600000)
  const localAt = Number.isFinite(start.getTime()) ? new Date(start.getTime()-start.getTimezoneOffset()*60000).toISOString().slice(0,16) : ''
  const repeatN = (task && task.schedule?.n) || 1
  const repeatUnit = (task && task.schedule?.unit) || 'days'

  const resetLabel = (USAGE_API && USAGE_API.sessionResetsAt && USAGE_API.sessionResetsAt > Date.now())
    ? new Date(USAGE_API.sessionResetsAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : (() => { const [h, m] = (SETTINGS.sessionStartTime || '02:00').split(':').map(Number); return `${String((h + 5) % 24).padStart(2, '0')}:${String(m || 0).padStart(2, '0')}` })()

  openModal(`
    <h2>${editing ? 'Edit task' : 'New task'}</h2>
    <div class="field">
      <label>Title <span style="color:var(--muted);font-weight:400">(optional)</span></label>
      <input type="text" id="f-title" value="${esc((task && task.title) || '')}" placeholder="e.g. Continue the bench run" />
    </div>
    <div class="field">
      <label>Prompt</label>
      <textarea id="f-prompt" placeholder="What should the agent do on each run?">${esc(task?.prompt)}</textarea>
    </div>
    <div class="field">
      <label>When</label>
      <div class="radio-row" id="f-sched">
        <button class="radio-chip${scheduleKind === 'repeat' ? ' on' : ''}" data-v="repeat">Repeats</button>
        <button class="radio-chip${scheduleKind === 'once' ? ' on' : ''}" data-v="once">Once</button>
        <button class="radio-chip${scheduleKind === 'at-next-reset' ? ' on' : ''}" data-v="at-next-reset">Claude reset (${resetLabel})</button>
      </div>
      <div id="f-repeat-wrap"${scheduleKind !== 'repeat' ? ' hidden' : ''} class="repeat-row" style="margin-top:10px">
        <span class="hint" style="margin:0">Every</span>
        <input type="number" id="f-repeat-n" min="1" value="${esc(repeatN)}" style="width:70px" />
        <select id="f-repeat-unit">
          ${['minutes', 'hours', 'days', 'weeks'].map(u => `<option value="${u}"${u === repeatUnit ? ' selected' : ''}>${u}</option>`).join('')}
        </select>
        <span class="hint" style="margin:0">starting</span>
      </div>
      <div id="f-once-wrap"${scheduleKind === 'at-next-reset' ? ' hidden' : ''} style="margin-top:10px">
        <input type="datetime-local" id="f-once" value="${esc(localAt)}" />
      </div>
      <div class="late-row" id="late-wrap"${scheduleKind !== 'repeat' ? ' hidden' : ''}>
        <label for="f-late">Skip if more than</label>
        <input type="number" id="f-late" min="0" max="999999" value="${esc(task?.schedule?.maxLateMinutes || 0)}" />
        <span>minutes late · 0 runs when available</span>
      </div>
    </div>
    <div class="row">
      <div class="field">
        <label>Model</label>
        <select id="f-model">${modelOptsHtml(taskModel)}</select>
      </div>
      <div class="field">
        <label>Effort</label>
        <select id="f-effort" ${!(MODELS.find(m=>m.id===taskModel)||MODELS[0]).effort ? 'disabled' : ''}>${effortOptsHtml(taskModel, taskEffort)}</select>
      </div>
    </div>
    <div class="field">
      <label>Mode</label>
      <div class="radio-row" id="f-mode">
        <button class="radio-chip${mode === 'fresh' ? ' on' : ''}" data-v="fresh">Fresh session</button>
        <button class="radio-chip${mode === 'resume-full' ? ' on' : ''}" data-v="resume-full">Resume (full)</button>
      </div>
      <div class="hint">A new recurring task uses a rolling conversation. Resume pins a specific conversation.</div>
    </div>
    <div class="field" id="f-session-wrap"${mode === 'fresh' ? ' hidden' : ''}>
      <label>Session to resume</label>
      <input type="text" id="f-codex" placeholder="Codex session ID" value="${esc(task && isCodex(task.model) ? task.sessionId : '')}" />
      <div class="session-list" id="f-sessions">${sessionListHtml(sessions, pickedSession)}</div>
    </div>
    <div class="field">
      <label>Project path <span style="color:var(--muted);font-weight:400">(cwd — optional)</span></label>
      <div style="display:flex;gap:6px">
        <input type="text" id="f-project" style="flex:1" value="${esc((task && task.projectPath) || '')}" placeholder="${esc(SETTINGS.defaultProjectPath || 'e.g. C:\\\\Users\\\\you\\\\project')}" />
        <button class="btn tiny" id="f-browse">Browse…</button>
      </div>
    </div>
    <div class="field">
      <label for="f-recovery">Who handles recovery?</label>
      <select id="f-recovery">
        <option value="inherit">Relay · follow settings</option>
        <option value="agent" ${task?.recovery === 'agent'?'selected':''}>Agent · no automatic retries from Relay</option>
      </select>
      <div class="hint">Choose Agent if it can restart itself. Relay still schedules the next regular run.</div>
      <label class="toggle"><input type="checkbox" id="f-lock" ${task?.noFallback?'checked':''}/> Keep this provider on a limit</label>
    </div>
    <div class="field" id="chrome-wrap">
      <label class="toggle"><input type="checkbox" id="f-chrome" ${task && task.chrome ? 'checked' : ''}/> Browser access (Claude in Chrome)</label>
      <div class="hint">Off = no browser tools. On drives your real Chrome profile — logged-in sessions included.</div>
    </div>
    <div class="modal-actions">
      <button class="btn ghost" data-close>Cancel</button>
      <button class="btn primary" id="f-submit">${editing ? (active(task) ? 'Save changes' : 'Save and schedule') : (scheduleKind === 'repeat' ? 'Schedule repeat' : 'Queue task')}</button>
    </div>
  `)

  const sessionWrap = modalEl.querySelector('#f-session-wrap')
  const onceWrap = modalEl.querySelector('#f-once-wrap')
  function agentFields() {
    const codex = isCodex(taskModel)
    modalEl.querySelector('#f-codex').hidden = !codex
    modalEl.querySelector('#f-sessions').hidden = codex
    modalEl.querySelector('#chrome-wrap').hidden = codex
    modalEl.querySelector('#f-lock').disabled = modalEl.querySelector('#f-recovery').value === 'agent'
  }
  modalEl.querySelector('#f-recovery').addEventListener('change',agentFields)
  agentFields()
  modalEl.querySelector('#f-mode').addEventListener('click', (e) => {
    const chip = e.target.closest('.radio-chip'); if (!chip) return
    mode = chip.dataset.v
    modalEl.querySelectorAll('#f-mode .radio-chip').forEach(c => c.classList.toggle('on', c === chip))
    sessionWrap.hidden = (mode === 'fresh')
  })
  modalEl.querySelector('#f-sessions')?.addEventListener('click', (e) => {
    const item = e.target.closest('.session-item[data-sid]'); if (!item) return
    pickedSession = item.dataset.sid
    modalEl.querySelectorAll('.session-item').forEach(s => s.classList.toggle('on', s === item))
    const projInput = modalEl.querySelector('#f-project')
    if (projInput && !projInput.value && item.dataset.cwd) projInput.value = item.dataset.cwd
  })
  modalEl.querySelector('#f-browse')?.addEventListener('click', async () => {
    const folder = await window.relay.browseFolder()
    if (folder) modalEl.querySelector('#f-project').value = folder
  })
  modalEl.querySelector('#f-model').addEventListener('change', (e) => {
    taskModel = e.target.value
    agentFields()
    syncEffortSelect(modalEl.querySelector('#f-effort'), taskModel)
  })
  modalEl.querySelector('#f-effort').addEventListener('change', (e) => { taskEffort = e.target.value })
  modalEl.querySelector('#f-sched').addEventListener('click', (e) => {
    const chip = e.target.closest('.radio-chip'); if (!chip) return
    scheduleKind = chip.dataset.v
    modalEl.querySelectorAll('#f-sched .radio-chip').forEach(c => c.classList.toggle('on', c === chip))
    onceWrap.hidden = (scheduleKind === 'at-next-reset')
    modalEl.querySelector('#f-repeat-wrap').hidden = (scheduleKind !== 'repeat')
    modalEl.querySelector('#late-wrap').hidden = scheduleKind !== 'repeat'
    if (!editing) modalEl.querySelector('#f-submit').textContent = scheduleKind === 'repeat' ? 'Schedule repeat' : 'Queue task'
  })

  modalEl.querySelector('#f-submit').addEventListener('click', async () => {
    const prompt = modalEl.querySelector('#f-prompt').value.trim()
    if (!prompt) { modalEl.querySelector('#f-prompt').focus(); return }
    const selectedSession = isCodex(taskModel) ? modalEl.querySelector('#f-codex').value.trim() : pickedSession
    if (mode !== 'fresh' && !/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(selectedSession || '')) { alert('Choose a valid session for the selected agent.'); return }
    let schedule
    if (scheduleKind === 'once') {
      const v = modalEl.querySelector('#f-once').value
      if (!v) { alert('Pick a date/time.'); return }
      schedule = { kind: 'once', at: new Date(v).toISOString() }
    } else if (scheduleKind === 'repeat') {
      const n = Number(modalEl.querySelector('#f-repeat-n').value)
      const maxLateMinutes = Number(modalEl.querySelector('#f-late').value)
      if (!Number.isInteger(n) || n < 1 || n > 99999) { alert('Choose a repeat interval between 1 and 99999.'); return }
      if (!Number.isInteger(maxLateMinutes) || maxLateMinutes < 0 || maxLateMinutes > 999999) { alert('Enter a valid number of minutes.'); return }
      const unit = modalEl.querySelector('#f-repeat-unit').value
      const v = modalEl.querySelector('#f-once').value
      if (!v) { alert('Pick the first run date/time.'); return }
      schedule = { kind:'repeat', n, unit, at:new Date(v).toISOString(), maxLateMinutes }
    } else {
      schedule = { kind: 'at-next-reset' }
    }
    if (editing && task.schedule?.kind === schedule.kind && localAt &&
        modalEl.querySelector('#f-once').value === localAt && schedule.at && task.schedule.at) schedule.at = task.schedule.at
    const payload = {
      title: modalEl.querySelector('#f-title').value.trim(),
      prompt,
      mode,
      sessionId: mode === 'fresh' ? null : selectedSession,
      projectPath: modalEl.querySelector('#f-project').value.trim(),
      model: taskModel || null,
      effort: modalEl.querySelector('#f-effort').value || null,
      recovery: modalEl.querySelector('#f-recovery').value,
      noFallback: modalEl.querySelector('#f-lock').checked,
      chrome: !isCodex(taskModel) && modalEl.querySelector('#f-chrome').checked,
      schedule,
    }
    const submit = modalEl.querySelector('#f-submit')
    submit.disabled = true
    try {
      const expected = editing ? {status:task.status,lastRunAt:task.lastRunAt,schedule:task.schedule} : null
      const result = editing ? await window.relay.update(task.id, payload, expected) : await window.relay.create(payload)
      if (result?.error) { alert(result.error); return }
      if (submit.isConnected) closeModal()
      if (!editing) { view = 0; provider.value = ''; search.value = '' }
      await refresh()
    } catch(e) { alert(e.message) }
    finally { submit.disabled = false }
  })
}


// ── welcome screen ───────────────────────────────────────────────────────────
let welcomePoller = null

async function openWelcome() {
  const scriptPath = await window.relay.statuslinePath().catch(() => '')
  const statusLineSnippet = `"statusLine": { "type": "command", "command": "node \\"${scriptPath}\\"" }`
  const api = await window.relay.claudeUsage().catch(() => null)
  const loggedIn = api && !api.error

  openModal(`
    <h2 style="margin-bottom:6px">Welcome to Claude Relay</h2>
    <p style="color:var(--subtle);margin:0 0 18px">Quick setup — takes about a minute.</p>

    <div class="field">
      <label>1 · Log in to Claude</label>
      <div id="welcome-login-state">
        ${loggedIn
          ? `<div style="color:var(--green);font-weight:600;padding:4px 0">✓ Logged in</div>`
          : `<button class="btn primary" id="welcome-login-btn">Log in to Claude</button>`}
      </div>
      <div class="hint">Lets Claude Relay read your exact session and weekly usage from Claude.ai.</div>
    </div>

    <div class="field">
      <label>2 · Enable live usage tracking <span style="color:var(--muted);font-weight:400">(recommended)</span></label>
      <div class="hint" style="margin-bottom:6px">Add this to <code>~/.claude/settings.json</code> — one-time setup, works for every Claude Code session on this machine:</div>
      <div style="display:flex;gap:6px;align-items:flex-start">
        <code id="welcome-snippet" style="flex:1;background:var(--panel-2);border:1px solid var(--border);border-radius:6px;padding:8px 10px;font-size:11px;word-break:break-all;display:block;line-height:1.5">${esc(statusLineSnippet)}</code>
        <button class="btn tiny" id="welcome-copy-btn" style="flex-shrink:0;margin-top:2px">Copy</button>
      </div>
    </div>

    <div class="field">
      <label>3 · Disable Extended usage in Claude.ai</label>
      <div class="hint">In your Claude.ai account settings, turn off <b>Extended usage</b> — otherwise Claude will spend credits past the free limit even while Claude Relay is paused waiting for a reset.</div>
    </div>

    <div class="field">
      <label>4 · Set up the <code>/relay</code> skill <span style="color:var(--muted);font-weight:400">(optional)</span></label>
      <div class="hint" style="margin-bottom:8px">Adds <code>relay</code> to your PATH and installs a Claude Code skill so you can type <code>/relay do X at 4pm</code> to schedule tasks without opening this app. No admin password needed.</div>
      <button class="btn" id="welcome-skill-btn">Set up /relay skill</button>
      <div id="welcome-skill-status" style="margin-top:6px;font-size:12px"></div>
    </div>

    <div class="note" style="border-left-color:var(--red);margin-top:4px">
      <b style="color:var(--text)">Before you queue tasks:</b> /relay runs Claude Code unattended with <code>--dangerously-skip-permissions</code> — this is required for headless sessions to edit files, run commands, and commit code without stopping to ask. Only queue prompts you trust, and make sure any sensitive or unbacked work in your project folders is backed up before running tasks.
    </div>

    <div class="modal-actions">
      <button class="btn ghost" id="welcome-skip-btn">Skip for now</button>
      <button class="btn primary" id="welcome-done-btn">All done</button>
    </div>
  `)

  const loginBtn = document.getElementById('welcome-login-btn')
  if (loginBtn) {
    loginBtn.addEventListener('click', async () => {
      await window.relay.claudeLogin()
      startWelcomePoller()
    })
  }

  document.getElementById('welcome-copy-btn').addEventListener('click', () => {
    navigator.clipboard.writeText(statusLineSnippet).catch(() => {})
    const btn = document.getElementById('welcome-copy-btn')
    if (btn) { btn.textContent = 'Copied!'; setTimeout(() => { if (btn) btn.textContent = 'Copy' }, 2000) }
  })

  document.getElementById('welcome-skill-btn').addEventListener('click', async () => {
    const statusEl = document.getElementById('welcome-skill-status')
    statusEl.style.color = 'var(--subtle)'
    statusEl.textContent = 'Installing…'
    const res = await window.relay.setupSkill()
    if (res.ok) {
      statusEl.style.color = 'var(--green)'
      statusEl.textContent = '✓ Done — open a new terminal and try /relay in Claude Code'
    } else {
      statusEl.style.color = 'var(--red)'
      statusEl.textContent = `✗ ${res.error}`
    }
  })
  document.getElementById('welcome-done-btn').addEventListener('click', dismissWelcome)
  document.getElementById('welcome-skip-btn').addEventListener('click', dismissWelcome)

  if (!loggedIn) startWelcomePoller()
}

function startWelcomePoller() {
  if (welcomePoller) return
  welcomePoller = setInterval(async () => {
    if (modalHost.hidden) { clearInterval(welcomePoller); welcomePoller = null; return }
    const api = await window.relay.claudeUsage().catch(() => null)
    if (api && !api.error) {
      clearInterval(welcomePoller)
      welcomePoller = null
      const state = document.getElementById('welcome-login-state')
      if (state) state.innerHTML = `<div style="color:var(--green);font-weight:600;padding:4px 0">✓ Logged in</div>`
      setTimeout(dismissWelcome, 1200)
    }
  }, 2000)
}

function dismissWelcome() {
  if (welcomePoller) { clearInterval(welcomePoller); welcomePoller = null }
  window.relay.setSettings({ hasSeenWelcome: true })
  closeModal()
  refresh()
}

// ── settings ────────────────────────────────────────────────────────────────
document.getElementById('settingsBtn').addEventListener('click', openSettings)

async function openSettings() {
  const s = SETTINGS
  const launchAtLogin = await window.relay.getLoginItem().catch(() => false)
  openModal(`
    <h2>Settings <span id="s-version" style="font-size:12px;font-weight:400;color:var(--muted)"></span></h2>
    <div class="row">
      <div class="field">
        <label>Default model</label>
        <select id="s-model">${modelOptsHtml(s.defaultModel || '')}</select>
      </div>
      <div class="field">
        <label>Default effort</label>
        <select id="s-effort">${effortOptsHtml(s.defaultModel || '', s.defaultEffort || '')}</select>
        <div class="hint">Tasks can override both per-task. Effort is disabled for Haiku.</div>
      </div>
    </div>
    <div class="field">
      <label>Claude CLI command</label>
      <input type="text" id="s-cmd" value="${esc(s.claudeCommand || 'claude')}" />
      <div class="hint">The binary Relay spawns. Use a full path if <code>claude</code> isn't on PATH.</div>
    </div>
    <div class="field">
      <label>Default project path (cwd)</label>
      <input type="text" id="s-proj" value="${esc(s.defaultProjectPath || '')}" placeholder="optional" />
    </div>
    <div class="field">
      <label>Fallback reset times <span style="color:var(--muted);font-weight:400">(used only when not logged in to Claude.ai)</span></label>
      <div class="hint" style="margin-bottom:8px">When logged in, exact reset times come from the API and these are ignored. When not logged in, set these to match when you typically start your Claude sessions so Relay can estimate when limits will clear.</div>
      <div class="row" style="margin-bottom:6px">
        <div class="field" style="margin-bottom:0">
          <label style="font-size:11.5px">Session start time (5h window)</label>
          <input type="time" id="s-session-start" value="${esc(s.sessionStartTime || '02:00')}" />
          <div class="hint">Reset fires at this time + 5h. E.g. start at 02:00 → reset at 07:00.</div>
        </div>
      </div>
      <div class="row">
        <div class="field" style="margin-bottom:0;flex:1.4">
          <label style="font-size:11.5px">Weekly start day (7d window)</label>
          <select id="s-weekly-day">${['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'].map(d=>`<option value="${d}"${(s.weeklyStartDay||'Monday')===d?' selected':''}>${d}</option>`).join('')}</select>
        </div>
        <div class="field" style="margin-bottom:0;flex:1">
          <label style="font-size:11.5px">Weekly start time</label>
          <input type="time" id="s-weekly-time" value="${esc(s.weeklyStartTime || '02:00')}" />
        </div>
      </div>
      <div class="note" style="margin-top:8px;border-left-color:var(--amber)">⚠ Incorrect values cause resume retries to fire before the limit clears. After 3 failed retries (every 2 min), Relay waits 1 hour and holds all pending tasks until the job succeeds.</div>
    </div>
    <div class="row">
      <div class="field">
        <label>Scheduler interval (s)</label>
        <input type="number" id="s-interval" min="5" value="${esc(s.schedulerIntervalSec || 20)}" />
      </div>
    </div>
    <div class="field">
      <label class="toggle"><input type="checkbox" id="s-auto" ${s.autoResumeOnLimit ? 'checked' : ''}/> Auto-resume when limit is hit</label>
      <div class="note">When a running task is stopped by a session or weekly usage limit, Relay automatically re-schedules it to resume at the exact moment that limit resets — no action needed.</div>
    </div>
    <div class="field">
      <label class="toggle"><input type="checkbox" id="s-fallback" ${s.fallbackOnLimit !== false ? 'checked' : ''}/> Fall back to the other subscription on a limit</label>
      <div class="note">Claude on cooldown → the task retries on Codex; Codex on cooldown → it retries on Claude. Only if both are limited does Relay pause it until the reset. The fallback starts a fresh session in the same folder and is told to continue the partial work.</div>
      <div class="row" style="margin-top:8px">
        <div class="field" style="margin-bottom:0;flex:1">
          <label style="font-size:11.5px">Claude limited → run on</label>
          <select id="s-fb-codex">${providerOptsHtml(true, s.fallbackCodexModel || 'gpt-6.1-sol')}</select>
        </div>
        <div class="field" style="margin-bottom:0;flex:1">
          <label style="font-size:11.5px">Codex limited → run on</label>
          <select id="s-fb-claude">${providerOptsHtml(false, s.fallbackClaudeModel || 'claude-sonnet-5-5')}</select>
        </div>
      </div>
    </div>
    <div class="field">
      <label class="toggle"><input type="checkbox" id="s-ext" ${s.allowExtendedUsage ? 'checked' : ''}/> Allow extended (paid) usage</label>
      <div class="note">ON: tasks run past your free limit and may spend credits. OFF: Relay pauses auto-runs at the threshold below and waits for the reset.</div>
      <div class="note" style="border-left-color:#e3b341;margin-top:6px">⚠ For this to prevent credit spending you must also disable <b>Extended usage</b> in your Claude.ai account settings — Relay cannot enforce this on its own.</div>
    </div>
    <div class="field"><label>Pause auto-runs at session % <span style="color:var(--muted);font-weight:400">(when extended usage is off)</span></label><input type="number" id="s-pause" min="1" max="100" value="${esc(s.pauseAtPct || 100)}" /></div>
    <div class="field">
      <label class="toggle"><input type="checkbox" id="s-skip" ${s.skipPermissions !== false ? 'checked' : ''}/> Autonomous execution (skip permission prompts)</label>
      <div class="note" style="border-left-color:var(--red)">ON: tasks run with <b>--dangerously-skip-permissions</b> — they can edit/run/<b>commit</b> unattended, with no approval gate. This is what makes tasks complete seamlessly. They run in the task's cwd and commit to git (reviewable/revertible), but only queue prompts you trust.</div>
    </div>
    <div class="field">
      <label class="toggle"><input type="checkbox" id="s-launch" ${launchAtLogin ? 'checked' : ''}/> Launch at login</label>
      <div class="hint">Start Relay automatically when you log in to Windows so the scheduler is always running and scheduled tasks never miss.</div>
    </div>
    <div class="field">
      <label>Claude Code integration</label>
      <div class="hint" style="margin-bottom:8px">Install the <code>/relay</code> skill so you can type <code>/relay do X at 4pm</code> in any Claude Code session to schedule tasks without opening this app.</div>
      <button class="btn" id="s-setup-skill">Set up /relay skill</button>
      <div id="s-skill-status" style="margin-top:6px;font-size:12px"></div>
    </div>
    <div class="field">
      <label class="toggle"><input type="checkbox" id="s-autoresume-skill" ${s.skillAutoResumeOnLimit ? 'checked' : ''}/> /relay-autoresume — self-schedule on session limit</label>
      <div class="note">When enabled and a Claude Code session has loaded the <code>/relay-autoresume</code> skill, hitting a usage limit will automatically schedule a resume at next reset — no manual action needed. Type <code>/relay-autoresume</code> at the start of any session you want this behaviour in. Off by default.</div>
    </div>
    <details style="margin-top:18px;border:1px solid var(--border);border-radius:8px;padding:10px 13px">
      <summary style="cursor:pointer;font-weight:650;font-size:13px;color:var(--subtle)">Security &amp; privacy</summary>
      <div style="margin-top:12px;display:flex;flex-direction:column;gap:10px;font-size:12.5px;color:var(--subtle)">
        <div><b style="color:var(--text)">What does "skip permissions" mean?</b><br>
        Tasks run with <code>--dangerously-skip-permissions</code> — Claude Code can edit files, run commands, and commit code with no approval gate. Only queue prompts you trust. You can turn this off in Settings if you want to supervise each run.</div>
        <div><b style="color:var(--text)">Can other people on my machine see my tasks?</b><br>
        Yes. Tasks and settings are stored in a plain JSON file in the app's data folder. Anyone with access to your machine can read or modify them. Treat your machine access accordingly.</div>
        <div><b style="color:var(--text)">Why does Claude Relay access my Claude.ai session?</b><br>
        To read your exact usage % and reset times directly from Claude.ai. This data is only sent back to Claude.ai — never stored or shared elsewhere.</div>
        <div><b style="color:var(--text)">Does Claude Relay send my prompts anywhere?</b><br>
        No. Prompts go directly to the Claude Code CLI on your machine. Claude Relay is a local scheduler only — no cloud component, no telemetry.</div>
      </div>
    </details>
    <div class="modal-actions">
      <button class="btn ghost" id="s-open-logs">Open logs folder</button>
      <span style="flex:1"></span>
      <button class="btn ghost" data-close>Close</button>
      <button class="btn primary" id="s-save">Save</button>
    </div>
  `)
  window.relay.version().then(v => { const el = document.getElementById('s-version'); if (el) el.textContent = `v${v}` })
  modalEl.querySelector('#s-open-logs').addEventListener('click', () => window.relay.openLogs())
  modalEl.querySelector('#s-setup-skill').addEventListener('click', async () => {
    const statusEl = document.getElementById('s-skill-status')
    statusEl.style.color = 'var(--subtle)'
    statusEl.textContent = 'Installing…'
    const res = await window.relay.setupSkill()
    if (res.ok) {
      statusEl.style.color = 'var(--green)'
      statusEl.textContent = '✓ /relay skill installed — open a new terminal and try it in Claude Code'
    } else {
      statusEl.style.color = 'var(--red)'
      statusEl.textContent = `✗ ${res.error}`
    }
  })
  modalEl.querySelector('#s-model').addEventListener('change', (e) => {
    syncEffortSelect(modalEl.querySelector('#s-effort'), e.target.value)
  })
  modalEl.querySelector('#s-save').addEventListener('click', async () => {
    const num = (sel, d) => { const v = parseInt(modalEl.querySelector(sel).value, 10); return isNaN(v) ? d : v }
    await window.relay.setLoginItem(modalEl.querySelector('#s-launch').checked)
    await window.relay.setSettings({
      defaultModel: modalEl.querySelector('#s-model').value,
      defaultEffort: modalEl.querySelector('#s-effort').value,
      claudeCommand: modalEl.querySelector('#s-cmd').value.trim() || 'claude',
      defaultProjectPath: modalEl.querySelector('#s-proj').value.trim(),
      sessionStartTime: modalEl.querySelector('#s-session-start').value || '02:00',
      weeklyStartDay: modalEl.querySelector('#s-weekly-day').value || 'Monday',
      weeklyStartTime: modalEl.querySelector('#s-weekly-time').value || '02:00',
      schedulerIntervalSec: Math.max(5, num('#s-interval', 20)),
      autoResumeOnLimit: modalEl.querySelector('#s-auto').checked,
      fallbackOnLimit: modalEl.querySelector('#s-fallback').checked,
      fallbackCodexModel: modalEl.querySelector('#s-fb-codex').value,
      fallbackClaudeModel: modalEl.querySelector('#s-fb-claude').value,
      allowExtendedUsage: modalEl.querySelector('#s-ext').checked,
      pauseAtPct: Math.min(100, Math.max(1, num('#s-pause', 100))),
      skipPermissions: modalEl.querySelector('#s-skip').checked,
      skillAutoResumeOnLimit: modalEl.querySelector('#s-autoresume-skill').checked,
    })
    closeModal()
    await refresh()
  })
}

// ── log viewer ────────────────────────────────────────────────────────────────
function openLog(title, text) {
  openModal(`
    <h2>Log — ${esc(title)}</h2>
    <div class="log-view">${esc(text)}</div>
    <div class="modal-actions"><button class="btn primary" data-close>Close</button></div>
  `)
}

// ── boot ──────────────────────────────────────────────────────────────────
window.relay.onChanged(() => refresh())
window.relay.version().then(v => { document.getElementById('appVersion').textContent = `v${v}` })
window.relay.onUpdateAvailable((version) => {
  const pill = document.getElementById('updatePill')
  pill.textContent = `↓ v${version} downloading…`
  pill.hidden = false
  pill.disabled = true
})
window.relay.onUpdateReady(() => {
  const pill = document.getElementById('updatePill')
  pill.textContent = '↑ Update ready — click to restart'
  pill.hidden = false
  pill.disabled = false
})
document.getElementById('updatePill').addEventListener('click', () => {
  const running = TASKS.filter(t => t.status === 'running')
  if (running.length && !confirm(`${running.length} task(s) still running — installing now will kill them and they will need to be re-armed. Install anyway?`)) return
  window.relay.installUpdate()
})
refresh().then(() => { if (!SETTINGS.hasSeenWelcome) openWelcome() })
refreshUsage()
// Store changes never trigger a usage API call.
setInterval(() => { refreshUsage(); render() }, 30000)
