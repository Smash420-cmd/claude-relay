#!/usr/bin/env node
'use strict'
// Smoke-tests every model + effort combo by running `claude -p "ok" --model X --effort Y`.
// Pass/fail based on exit code. Prints a summary table at the end.
// Usage: node scripts/test-models.js
const { spawnSync } = require('child_process')
const { buildArgs, buildCodexArgs, isCodexModel, scrubSecrets } = require('../src/executor')

const { BUNDLED: MODELS } = require('./models')
const offline = process.argv.includes('--offline')

const results = []

function run(model, effort) {
  // Same arg builders the executor uses, so the smoke test covers the real routing.
  const codex = isCodexModel(model)
  const task = { model, effort, mode: 'fresh' }
  const args = codex ? buildCodexArgs(task, { skipPermissions: true }) : buildArgs(task, { skipPermissions: true })

  const label = `${model || 'default'} / effort=${effort || 'default'}`
  process.stdout.write(`  testing ${label} ... `)

  if (offline) {
    const assert = require('node:assert/strict')
    assert.equal(codex, MODELS.find(m=>m.id===model).group === 'Codex (OpenAI)')
    if (model) assert.equal(args[args.indexOf(codex ? '-m' : '--model')+1],model)
    if (effort) assert.ok(args.includes(codex ? 'model_reasoning_effort="'+effort+'"' : effort))
    if (/haiku/i.test(model)) assert.ok(!args.includes('--effort'))
    results.push({ label, ok:true })
    console.log('ARGS OK')
    return true
  }
  const res = spawnSync(codex ? 'codex' : 'claude', args, {
    input: 'Reply with only the single word: ok',
    env: scrubSecrets(process.env),
    shell: process.platform === 'win32',
    timeout: 180000,
    encoding: 'utf8',
  })

  const ok = res.status === 0
  const note = res.error ? res.error.message : (ok ? '' : (res.stderr || res.stdout || '').trim().slice(0, 120))
  console.log(ok ? 'PASS' : `FAIL — ${note}`)
  results.push({ label, ok, note })
  return ok
}

console.log('\n=== relay model + effort smoke test ===\n')

for (const m of MODELS) {
  console.log(`\n[ ${m.label} ]`)
  // no effort flag
  run(m.id, null)
  // each effort level
  if (m.effort) {
    for (const e of m.effort) run(m.id, e)
  }
}

console.log('\n=== results ===')
const passed = results.filter(r => r.ok).length
const failed = results.filter(r => !r.ok)
console.log(`${passed}/${results.length} passed`)
if (failed.length) {
  console.log('\nFailed:')
  for (const f of failed) console.log(`  FAIL  ${f.label}${f.note ? ' — ' + f.note : ''}`)
}
console.log()
process.exit(failed.length ? 1 : 0)
