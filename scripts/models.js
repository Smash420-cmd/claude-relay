'use strict'
// Used from the unpacked CLI, the desktop app and model checks. No network.
const fs = require('fs')
const os = require('os')
const path = require('path')
const { EFFORT_ORDER } = require('./effort')
const BUNDLED = [
  { id: '',                          label: 'Default · no --model (CLI decides)', group: null, effort: ['low','medium','high','max'] },
  { id: 'claude-opus-5-5',            label: 'Opus 5.5',                  group: 'Current', effort: ['low','medium','high'], def: 'medium' },
  { id: 'claude-sonnet-5-5',          label: 'Sonnet 5.5',                group: 'Current', effort: ['low','medium','high','xhigh','max'] },
  { id: 'claude-haiku-5-5',  label: 'Haiku 5.5',                 group: 'Current', effort: null },
  { id: 'claude-haiku-4-5-20251001',  label: 'Haiku 4.5',                 group: 'Legacy', effort: null },
  { id: 'claude-fable-5-2',           label: 'Fable 5.2 (Max plan only)', group: 'Max plan', effort: ['low','medium','high'] },
  { id: 'claude-fable-5-1',           label: 'Fable 5.1 (Max plan only)', group: 'Max plan', effort: ['low','medium','high'] },
  { id: 'claude-fable-5',             label: 'Fable 5 (Max plan only)',   group: 'Max plan', effort: ['low','medium','high'] },
  { id: 'gpt-6.3-astra',                label: 'GPT-6.3 Astra',               group: 'Codex (OpenAI)', effort: ['low','medium','high','xhigh','max','ultra','persistent'] },
  { id: 'gpt-6.2-astra',                label: 'GPT-6.2 Astra',               group: 'Codex (OpenAI)', effort: ['low','medium','high','xhigh','max','ultra'] },
  { id: 'gpt-6.2-sol',                label: 'GPT-6.2 Sol',               group: 'Codex (OpenAI)', effort: ['low','medium','high','xhigh','max','ultra'] },
  { id: 'gpt-6.1-terra',                label: 'GPT-6.1 Terra',               group: 'Codex (OpenAI)', effort: ['low','medium','high','xhigh','max','ultra'] },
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

function getModels(file = path.join(process.env.CODEX_HOME || path.join(os.homedir(),'.codex'),'models_cache.json')) {
  let data
  try { data = JSON.parse(fs.readFileSync(file,'utf8')) } catch { return BUNDLED }
  if (!Array.isArray(data?.models)) return BUNDLED
  const seen = new Set()
  const choices = []
  for (const entry of data.models) {
    const id = entry?.slug
    if (entry?.visibility !== 'list' || typeof id !== 'string' ||
        !/^(?:gpt-|codex-|o\d)[a-z0-9_.-]{1,100}$/i.test(id) || seen.has(id)) continue
    const known = BUNDLED.find(m=>m.id===id)
    const levels = Array.isArray(entry.supported_reasoning_levels) ? entry.supported_reasoning_levels : []
    const supported = EFFORT_ORDER.filter(e=>levels.some(l=>l?.effort===e))
    const effort = supported.length ? supported : known?.effort
    if (!effort) continue
    const label = known?.label || id
    const def = effort.includes(entry.default_reasoning_level) ? entry.default_reasoning_level : undefined
    choices.push({ id, label, group:'Codex (OpenAI)', effort, def })
    seen.add(id)
  }
  if (!choices.length) return BUNDLED
  return [...BUNDLED.filter(m=>m.group!=='Codex (OpenAI)'), ...choices]
}

module.exports = { getModels, BUNDLED }
