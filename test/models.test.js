'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')
const { spawnSync } = require('node:child_process')
const { buildArgs, buildCodexArgs, fallbackFor } = require('../src/executor')
function isolated(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'relay-models-'))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  const env = { ...process.env, CODEX_HOME:root, USERPROFILE:root, HOME:root, APPDATA:root, XDG_CONFIG_HOME:root }
  const cli = (...args)=>spawnSync(process.execPath,[require.resolve('../scripts/relay'),...args],{encoding:'utf8',env})
  return { file:path.join(root,'models_cache.json'),cli }
}
test('the offline catalogue includes current models, effort limits and legacy pins', t=>{
  const { file } = isolated(t)
  const { getModels } = require('../scripts/models')
  const list = getModels(file)
  assert.equal(new Set(list.map(m=>m.id)).size,list.length)
  for (const id of ['gpt-6.3-astra','gpt-6.2-astra','gpt-6.2-sol','gpt-6.1-terra','gpt-6.1-sol']) {
    const m = list.find(m=>m.id===id)
    assert.ok(m?.effort.includes('ultra'),id)
    assert.equal(m.effort.includes('persistent'),id==='gpt-6.3-astra')
    assert.equal(m.group,'Codex (OpenAI)')
    assert.ok(buildCodexArgs({model:id}).includes(id))
  }
  assert.equal(list.find(m=>m.id==='claude-haiku-5-5').effort,null)
  assert.ok(list.find(m=>m.id==='claude-haiku-4-5-20251001'))
  fs.writeFileSync(file,'{')
  assert.deepEqual(getModels(file),list)
})
test('CLI exposes only listed model metadata, respects local efforts, drops unsafe or hidden IDs', t=>{
  const {file,cli} = isolated(t)
  const item={slug:'gpt-new',visibility:'list',display_name:'New',default_reasoning_level:'high',
    supported_reasoning_levels:[{effort:'high'},{effort:'invalid'}],instructions:'private'}
  fs.writeFileSync(file,JSON.stringify({models:[item,item,{...item,slug:'gpt-6.1-sol',visibility:'hide'},
    {...item,slug:'claude-other'},{...item,slug:'gpt-unsafe&x'}]}))
  const r=cli('models','--json')
  assert.equal(r.status,0,r.stderr)
  const choices=JSON.parse(r.stdout)
  assert.equal(choices.filter(m=>m.id==='gpt-new').length,1)
  assert.deepEqual(choices.find(m=>m.id==='gpt-new').effort,['high'])
  assert.ok(choices.some(m=>m.id==='claude-haiku-5-5'))
  assert.ok(!/private|unsafe|claude-other|gpt-6.1-sol/.test(r.stdout))
})
test('Claude fallback never gets a Codex-only effort, Haiku execution omits effort',()=>{
  const settings={fallbackClaudeModel:'claude-sonnet-5-5'}
  assert.equal(fallbackFor({model:'gpt-6.3-astra',effort:'persistent'},settings).effort,'max')
  assert.equal(buildArgs({model:'claude-haiku-5-5',effort:'high'}).includes('--effort'),false)
})
test('persistent can be scheduled only on a model offering it',t=>{
  const {cli}=isolated(t)
  const schedule=model=>cli('schedule','--at','+10m','--prompt','test','--model',model,'--effort','persistent')
  assert.equal(schedule('gpt-6.3-astra').status,0)
  assert.notEqual(schedule('gpt-6.2-sol').status,0)
  assert.notEqual(schedule('claude-sonnet-5-5').status,0)
})
test('renderer lists the new IDs in task and fallback selectors with their actual efforts',()=>{
  const src=fs.readFileSync(require.resolve('../renderer/app.js'),'utf8')
  const vm=require('node:vm')
  const ctx={esc:String,models:require('../scripts/models').BUNDLED}
  vm.runInNewContext(src.slice(src.indexOf('let MODELS ='),src.indexOf('const usageEl ='))+'\nMODELS=models',ctx)
  for (const m of ctx.models.filter(x=>x.id)) {
    assert.ok(ctx.modelOptsHtml('').includes('value="'+m.id+'"'))
    const codex=m.group==='Codex (OpenAI)'
    assert.ok(ctx.providerOptsHtml(codex,'').includes('value="'+m.id+'"'))
    assert.ok(!ctx.providerOptsHtml(!codex,'').includes('value="'+m.id+'"'))
    const html=ctx.effortOptsHtml(m.id,'')
    assert.equal(typeof html,'string')
    for (const level of m.effort || []) assert.ok(html.includes('value="'+level+'"'))
    assert.equal(html.includes('value="persistent"'),m.id==='gpt-6.3-astra')
  }
  assert.ok(ctx.modelOptsHtml('gpt-saved').includes('gpt-saved (saved)'))
})

test('Fable 5.2 stays an explicit Claude choice with the premium effort cap', t=>{
  const {cli,file}=isolated(t)
  const id='claude-fable-5-2'
  fs.writeFileSync(file,JSON.stringify({models:[{slug:'gpt-6.1-sol',visibility:'list'}]}))
  const rows=JSON.parse(cli('models','--json').stdout)
  const m=rows.find(row=>row.id===id)
  assert.ok(m,'Fable 5.2 missing from relay models')
  assert.equal(m.group,'Max plan')
  assert.deepEqual(m.effort,['low','medium','high'])
  assert.equal(require('../scripts/models').BUNDLED[0].id,'')
  const schedule=level=>cli('schedule','--at','+10m','--prompt','test','--model',id,'--effort',level,'--json')
  const scheduled=schedule('high')
  assert.equal(scheduled.status,0,scheduled.stderr)
  assert.equal(JSON.parse(scheduled.stdout).model,id)
  assert.notEqual(schedule('xhigh').status,0)
  const args=buildArgs({model:id,effort:'max'})
  assert.equal(args[args.indexOf('--model')+1],id)
  assert.equal(args[args.indexOf('--effort')+1],'high')
  assert.ok(fs.readFileSync(require.resolve('../main.js'),'utf8').includes(id),'missing from the generated skill')
})
