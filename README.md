# /relay

Schedule recurring Claude Code and Codex jobs from a Windows tray app. Set the folder, prompt, model and schedule once. Use **Recurring** to see what ran and what’s due, and **Attention** to catch failures even after a job schedules its next run.

**0.5.0** adds per-job recovery settings, optional late cutoffs and a retry-safe CLI. Existing tasks keep their recovery and catch-up behaviour. Explicit Claude resumes stop for review if their conversation is missing.

---

## Install

1. Go to [Releases](https://github.com/Smash420-cmd/claude-relay/releases)
2. Download the `Relay-Setup-<version>.exe` installer.
3. Run the installer — /relay starts immediately and lives in your system tray

Install and sign in to the local CLI you plan to use. Install both to use cross-provider fallback. Check **Settings** before scheduling. Autonomous execution is enabled by default and can bypass approval prompts and the Codex sandbox. Only schedule trusted tasks.

---

## Running a routine

1. Choose **New task → Repeats** and set the first run in local time. A late cutoff of 0 keeps catch-up enabled. Set 30 to skip a run that is more than 30 minutes late, for example a time-sensitive social post. Relay checks lateness when it can dispatch the job.
2. Pick the model, project and prompt. Use **Agent** recovery when the agent or a separate supervisor already manages restarts. Relay still schedules the next occurrence but skips automatic login retries, limit continuations and provider fallback. The separate Claude auto-resume skill is independently armed.
3. Expand the task to skip the next run, queue an extra one-off copy, or inspect up to ten recent outcomes. **Pause** keeps a routine in place. **Resume** skips missed repeat slots. **Stop** on a running task cancels its schedule.
4. For smaller allowances, keep **Relay** recovery. A limit can trigger fallback to a different provider in the same folder unless you lock the provider. Claude reset times can hold the queue. A Codex-only stop has no corresponding reset clock.

Closing the window leaves the scheduler in the tray. The PC needs to be awake with Relay running to dispatch on time.

---

## Setup

### 1. Log in to Claude
Open /relay → the usage panel will prompt you to **Log in to Claude** if you haven't already. This lets /relay read your exact usage from Claude.ai.

### 2. Set up the /relay skill (optional but recommended)
In Settings, click **Set up /relay skill**. This:
- Adds the `relay` command to your PATH
- Installs the `/relay` Claude Code skill so you can schedule tasks from inside any Claude session
- Live status line tracking is a separate setup step shown on the welcome screen.

### 3. Disable Extended usage (important)
In your Claude.ai account settings, turn off **Extended usage** — otherwise Claude will spend credits past the free limit even when /relay is waiting to pause.

---

## /relay Claude Code skill

After running Setup, type `/relay` inside any Claude Code session to schedule tasks with natural language:

```
/relay build the payment flow at 9am tomorrow
/relay run the test suite in 30 minutes using Opus 4.8
/relay continue this at next reset
```

The generated skill is available to Claude Code clients using the local commands folder.

To schedule a follow-up that resumes the current session:

```bash
relay schedule --model claude-sonnet-5-5 --effort high --resume current --at next-reset --cwd "C:\my\project" --prompt "continue"
```

### /relay-autoresume

Type `/relay-autoresume` at the start of any session to arm it for automatic relay when a usage limit is hit. If the session hits the 5h or 7d limit, Claude will automatically schedule a resume at next reset — no manual action needed.

Requires **"/relay-autoresume — self-schedule on session limit"** to be enabled in Settings.

---

## Settings

| Setting | Default | What it does |
|---------|---------|--------------|
| Claude CLI command | `claude` | Path to the Claude Code binary if it's not on PATH |
| Default project path | — | Fallback cwd for tasks that don't set their own |
| Default model | — | Preselect a model for new tasks or leave it to the CLI |
| Default effort | — | Initial effort for new tasks |
| Session start | 02:00 | The estimated reset is five hours later |
| Auto-resume on limit | On | Queue a continuation after a Claude limit where possible |
| Allow extended usage | Off | Let tasks run past the free limit (spends credits) |
| Skip permissions | On | Run tasks unattended without permission prompts |
| Launch at login | Off | Start /relay automatically when Windows starts |

---

## Choosing a model

Use `relay models` or `relay models --json` to see IDs and effort levels. New task, Settings and fallback menus use the same catalogue. Relay reads visible models from the Codex cache on this PC whenever you open a picker. Without a usable cache, the bundled list includes GPT-6.3 Astra, GPT-6.2 Astra, GPT-6.2 Sol and GPT-6.1 Terra. Existing tasks keep their saved model even if it leaves the list.

Select **Fable 5.2** under **Max plan** or use `--model claude-fable-5-2` with `--effort low`, `medium` or `high`. Relay leaves the default unchanged.

For Haiku 5.5, use `--model claude-haiku-5-5` and omit effort. Persistent effort is available on supported Codex models. Relay’s 45-minute run limit still applies.

## Queue work from a terminal

For a recurring job managed by an agent, use a unique request key. If a reply is lost, retry with the same key and arguments to get the original ID. Different arguments with that key are rejected. Keys persist until the task is deleted. They prevent duplicate submissions, and do not guarantee that external actions happen exactly once.

```bash
relay schedule --every 1d --at +1h --max-late 30 --key daily-check-v1 --recovery agent --model gpt-5.5 --effort high --json --prompt "Review yesterday's report"
relay list --json
relay pause <id>
relay resume <id>
relay run <id>
```

JSON receipts omit titles, prompts and project paths. CLI scheduling requires Node.js. Additional examples follow.

```bash
relay schedule --model claude-sonnet-5 --effort high --at next-reset --resume current --prompt "continue the bench run"
relay schedule --model claude-sonnet-5 --effort high --at +30m --prompt "build day 7"
relay list
relay cancel <id>
relay log <id>    # print the task log; last line "# session: <uuid>" is the resume target
relay restart     # signal the tray app to relaunch
```

`relay` as a bare command only works once the PATH has been set up in Settings — otherwise call
`node <install>/scripts/relay.js`. Keep `--prompt` last: a multi-line value swallows later flags.

**Key flags:**
- `--model` is required. Model IDs beginning with gpt-, codex- or o followed by a digit use Codex.
- `--effort` is required except for Haiku. Select an effort supported by your model.
- `--every 30m|4h|1d|1w` repeats on a fixed interval. Use `--max-late <minutes>` to skip stale runs.
- `--no-fallback` keeps the provider fixed. `--recovery agent` leaves recovery to the caller.
- `--resume current` — auto-detects the live Claude Code session
- `--resume <uuid>` — resume a specific session (get the UUID from `relay log <id>`)
- `--at next-reset | +30m | +2h | <ISO datetime>` — omitted means `next-reset`, **not** now
- `--mode fresh | resume-full`
- `--session-policy keep | ephemeral | rolling:Nd` — defaults: one-offs `ephemeral`, repeats `rolling:7d` (`rolling:28d` at ≥7d cadence), resumes forced to `keep`

### Chaining tasks across sessions

Check the task log for the session ID. Use `--session-policy keep` on the original job if you need its conversation later. Successful ephemeral runs can remove the transcript.

```bash
relay log <task-id>        # last line: "# session: 550e8400-e29b-41d4-a716-..."
relay schedule --model claude-sonnet-5-5 --effort high --resume <uuid> --cwd "C:\my\project" --at +1h --prompt "next step"
```

---

## Build from source

```bash
git clone https://github.com/Smash420-cmd/claude-relay.git
cd claude-relay
npm install
npm start              # run in dev mode
npm run build          # build the Windows installer to dist/
npm run publish-retry  # build + upload to GitHub Releases (retries past Windows Defender EPERM)
npm run check          # syntax checks and offline regression tests
```

Data and logs live under Electron's userData directory — **Settings → Open logs folder** will take you there.

---

## License

MIT — see [LICENSE](LICENSE)
