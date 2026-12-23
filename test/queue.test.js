'use strict'
// Exercise the real IPC handlers with an in-memory store and no live agents.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const vm = require('node:vm')
const path = require('node:path')
const fs = require('node:fs')
const source = fs.readFileSync(require.resolve('../main.js'), 'utf8')
function fixture(overrides = {}) {
  const handlers = {}
  const task = { id: 'demo', mode: 'fresh', prompt: 'work', model: 'claude-sonnet-5-5',
    status: 'scheduled', schedule: { kind:'once', at:'2026-01-01T00:00:00Z' }, ...overrides }
  const tasks = [task], runs = []
  const settings = { autoResumeOnLimit:true, fallbackCodexModel:'gpt-5.5', allowExtendedUsage:true }
  const ctx = {
    console, require: require('node:module').createRequire(require.resolve('../main.js')),
    ipcMain: { handle: (name, fn) => { handlers[name] = fn } },
    uid: () => 'next', notifyChange() {}, running: new Map(),
    store: { getTask:id => tasks.find(t => t.id === id), getTasks:()=>tasks, addTask:t=>tasks.push(t),
      getSettings:()=>settings, setSettings:patch=>Object.assign(settings, patch),
      updateTask(id, patch) {
        const t = tasks.find(t => t.id === id)
        if (!t) return null
        const changes = typeof patch === 'function' ? patch(t) : patch
        return changes && Object.assign(t,changes)
      } },
    scheduler: require('../src/scheduler'),
    executor: { ...require('../src/executor'), runTask: async t => {
      runs.push(t.model)
      return { status:'stopped', exitCode:1, resultSessionId:'thread' }
    } },
    hygiene: { beforeRun:t=>t, injectContext:t=>t, afterRun:()=>null },
    sessions: { transcriptMtime:()=>null },
    interlinked: { taskStarted:async()=>null, taskFinished:async()=>{} },
    fetchClaudeUsage:async()=>null, isLimitFalsePositive:()=>false, pickResetAt:()=>null,
  }
  vm.runInNewContext(source.slice(source.indexOf('function historyPatch('), source.indexOf('function makeTray()')) +
    '\nregisterIpc()', ctx)
  return { task, tasks, ctx, runs, call:(op,...args)=>handlers['relay:'+op](null,...args) }
}
test('editing a paused reset task preserves both the pause and its deadline', async () => {
  const at = new Date(Date.now()+60000).toISOString()
  const {task,call} = fixture({status:'paused',schedule:{kind:'at-next-reset',at}})
  await call('update',task.id,{prompt:'edit',schedule:{kind:'at-next-reset'},status:'scheduled'})
  assert.equal(task.status,'paused')
  assert.equal(task.schedule.at,at)
})
test('an edit to next reset materialises a deadline and cannot overwrite a concurrent run', async () => {
  const {task,call} = fixture()
  await call('update',task.id,{schedule:{kind:'at-next-reset'}})
  assert.ok(Date.parse(task.schedule.at)>Date.now())
  task.status = 'running'
  await call('update',task.id,{status:'scheduled',prompt:'changed'})
  assert.equal(task.status,'running')
  assert.equal(task.prompt,'work')
})
test('pause and resume skip missed occurrences', async () => {
  const {task,call} = fixture({schedule:{kind:'repeat',unit:'hours',n:1,at:new Date(0).toISOString()}})
  await call('set-paused',task.id,true)
  assert.equal(task.status,'paused')
  await call('set-paused',task.id,false)
  assert.ok(Date.parse(task.schedule.at)>Date.now())
})
test('an agent that handles recovery gets one attempt, no fallback or new job',async()=>{
  const {task,ctx,tasks,runs} = fixture({recovery:'agent'})
  await ctx.runDueTask(task)
  assert.equal(task.status,'stopped')
  assert.equal(runs.length,1)
  assert.equal(tasks.length,1)
})
test('cancel during startup never launches a process',async()=>{
  const {task,ctx,runs,call} = fixture()
  ctx.interlinked.taskStarted = async()=>call('cancel',task.id)
  await ctx.runDueTask(task)
  assert.equal(runs.length,0)
})
test('cancel during limit check prevents fallback and repeat rearming',async()=>{
  const {task,ctx,runs,call} = fixture({schedule:{kind:'repeat',n:2,unit:'hours',at:new Date().toISOString()}})
  ctx.fetchClaudeUsage = async()=>call('cancel',task.id)
  await ctx.runDueTask(task)
  assert.equal(runs.length,1)
  assert.equal(task.status,'cancelled')
})
test('provider changes detach rolling context and preserve explicit resume history',async()=>{
  const {task,call} = fixture({sessionPolicy:'rolling:7d',rollSessionId:'old'})
  await call('update',task.id,{mode:'resume-full',sessionId:'new',model:'gpt-5.5'})
  assert.equal(task.rollSessionId,null)
  assert.equal(task.sessionPolicy,'keep')
})
test('duplicate reset requests create one continuation with the right session',async()=>{
  const {task,tasks,call} = fixture({status:'stopped',resultSessionId:'thread'})
  await Promise.all([call('resume-at-reset',task.id), call('resume-at-reset',task.id)])
  assert.equal(tasks.length,2)
  assert.equal(tasks[1].sessionId,'thread')
})
test('CLI retries share a receipt and JSON list omits prompt content', t=>{
  const home = fs.mkdtempSync(path.join(require('os').tmpdir(),'relay-cli-'))
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}))
  const cli = (...args)=>require('child_process').spawnSync(process.execPath,[require.resolve('../scripts/relay.js'),...args],{
    encoding:'utf8',env:{...process.env,HOME:home,USERPROFILE:home,APPDATA:home,XDG_CONFIG_HOME:home}})
  const args = ['schedule','--prompt','private text','--model','gpt-5.5','--effort','high','--at','+5m','--recovery','agent','--key','check-1','--json']
  const first = JSON.parse(cli(...args).stdout)
  const second = JSON.parse(cli(...args).stdout)
  assert.equal(first.id,second.id)
  assert.equal(second.duplicate,true)
  assert.notEqual(cli(...args,'--prompt','different').status,0)
  const list = cli('list','--json').stdout
  assert.ok(!list.includes('private text'))
  assert.equal(JSON.parse(list).length,1)
  assert.equal(JSON.parse(list)[0].recovery,'agent')
  assert.notEqual(cli(...args,'--recovery','typo').status,0)
  assert.notEqual(cli(...args,'--resume','current').status,0)
})
test('skip moves just the next recurring run and rejects a stale double-click', async()=>{
  const at = new Date(Date.now()+60000).toISOString()
  const {task,call} = fixture({schedule:{kind:'repeat',unit:'hours',n:2,at}})
  await call('skip-next',task.id,at)
  await call('skip-next',task.id,at)
  assert.equal(Date.parse(task.schedule.at),Date.parse(at)+7200000)
})
test('an extra run has its own id and leaves the original slot and recovery untouched',async()=>{
  const {task,tasks,call} = fixture({recovery:'agent',schedule:{kind:'repeat',unit:'days',n:1,at:'2030-01-01T00:00:00Z'}})
  const before = JSON.stringify(task)
  await call('run-now',task.id)
  assert.equal(JSON.stringify(task),before)
  assert.equal(tasks[1].recovery,'agent')
  assert.equal(tasks[1].schedule.kind,'once')
})
test('repeat keeps a bounded outcome history without storing prompts or log text',async()=>{
  const {task,ctx} = fixture({recovery:'agent',schedule:{kind:'repeat',unit:'hours',n:1,at:new Date().toISOString()}})
  for(let i=0;i<12;i++) {
    task.schedule.at = new Date(Date.now()-1).toISOString()
    await ctx.runDueTask(task)
  }
  assert.equal(task.history.length,10)
  assert.equal(task.history[0].outcome,'stopped')
  assert.equal(task.status,'scheduled')
  assert.ok(!JSON.stringify(task.history).includes('work'))
})
test('a lost explicit Claude conversation never replays the job from scratch',async()=>{
  const {task,ctx,runs} = fixture({mode:'resume-full',sessionId:'gone'})
  await ctx.runDueTask(task)
  assert.equal(runs.length,0)
  assert.equal(task.status,'failed')
  assert.equal(task.lastIssue,'missing-session')
})
test('late repeats skip stale work only when requested, and stay on their original grid',async()=>{
  for(const maxLateMinutes of [0,15]) {
    const at = new Date(Date.now()-30*60000).toISOString()
    const {ctx,runs,task} = fixture({recovery:'agent',schedule:{kind:'repeat',n:1,unit:'days',at,maxLateMinutes}})
    await ctx.runDueTask(task)
    assert.equal(runs.length,maxLateMinutes?0:1)
    assert.equal(task.status,'scheduled')
    assert.equal(task.lastOutcome,maxLateMinutes?'skipped':'stopped')
    assert.ok(Date.parse(task.schedule.at)>Date.now())
    assert.equal(new Date(task.schedule.at).getMinutes(),new Date(at).getMinutes())
  }
})
test('a busy conversation skips one occurrence, not the whole series',async()=>{
  const {ctx,runs,task} = fixture({mode:'resume-full',sessionId:'busy',
    schedule:{kind:'repeat',n:1,unit:'days',at:new Date().toISOString()}})
  ctx.sessions = { transcriptMtime:Date.now, findSessionCwd:()=>null, activeSessionIds:()=>new Set(['busy']) }
  await ctx.runDueTask(task)
  assert.equal(runs.length,0)
  assert.equal(task.status,'scheduled')
  assert.equal(task.lastOutcome,'skipped')
})
test('an outdated editor cannot re-arm a task which already ran',async()=>{
  const {task,call} = fixture({status:'succeeded',lastRunAt:new Date().toISOString()})
  const result = await call('update',task.id,{prompt:'changed'},{status:'scheduled',lastRunAt:null})
  assert.ok(result?.error)
  assert.equal(task.status,'succeeded')
})
test('an unexpected launch error records a failure and preserves the next repeat',async()=>{
  const {ctx,task} = fixture({schedule:{kind:'repeat',n:1,unit:'days',at:new Date().toISOString()}})
  ctx.executor.runTask=async()=>{throw new Error('launch failed')}
  await ctx.runDueTask(task)
  assert.equal(task.lastOutcome,'failed')
  assert.equal(task.status,'scheduled')
  assert.ok(Date.parse(task.schedule.at)>Date.now())
})
test('session lookup and CLI resume current use the same selected Claude profile as execution',t=>{
  const home=fs.mkdtempSync(path.join(require('os').tmpdir(),'relay-profile-'))
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}))
  const env={...process.env,HOME:home,USERPROFILE:home,APPDATA:home,XDG_CONFIG_HOME:home}
  delete env.CLAUDE_CONFIG_DIR
  fs.writeFileSync(path.join(home,'.claude-account'),'b')
  for(const [dir,id] of [['.claude','first'],['.claude-b','second']]){
    const base=path.join(home,dir)
    fs.mkdirSync(path.join(base,'projects','demo'),{recursive:true})
    fs.mkdirSync(path.join(base,'sessions'))
    fs.writeFileSync(path.join(base,'projects','demo',id+'.jsonl'),'{}')
    fs.writeFileSync(path.join(base,'sessions','1.json'),JSON.stringify({sessionId:id}))
  }
  const run=(...args)=>require('child_process').spawnSync(process.execPath,args,{env,encoding:'utf8'})
  const check=run('-e',"const s=require("+JSON.stringify(require.resolve('../src/sessions'))+");console.log([!!s.transcriptMtime('first'),!!s.transcriptMtime('second'),...s.activeSessionIds().keys()].join(','))")
  assert.equal(check.stdout.trim(),'false,true,second',check.stderr)
  const receipt=run(require.resolve('../scripts/relay.js'),'schedule','--model','claude-sonnet-5-5','--effort','high','--at','+20m','--prompt','test','--resume','current')
  assert.match(receipt.stdout,/session second/)
})

// ── the time limit of a run ──
const executor = require('../src/executor')
test('a run gets 45 minutes, or its own limit, and a resume keeps it',()=>{
  assert.equal(executor.maxMinutesFor({}),45)
  assert.equal(executor.maxMinutesFor({maxMinutes:90}),90)
  for (const bad of [0,-5,721,'90',NaN]) assert.equal(executor.maxMinutesFor({maxMinutes:bad}),45)
  assert.equal(executor.resumeTaskFor({id:'a',title:'T',maxMinutes:90},'x',1,'b','now').maxMinutes,90)
  assert.ok(!('maxMinutes' in executor.resumeTaskFor({id:'a',title:'T'},'x',1,'b','now')))
})
test('time in a queue is not counted, but a waiter that stopped touching its file does not pause for ever',t=>{
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(),'relay-wait-')), f = path.join(dir,'w'), M = 60000
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const touch = at => { fs.writeFileSync(f,''); fs.utimesSync(f,at/1000,at/1000) }
  const up = executor.runClock(10*M,f,0)
  assert.equal(up(9*M),false)
  for (let m=10;m<=60;m++) { touch(m*M); assert.equal(up(m*M),false) }        // 51 minutes in the queue
  assert.equal(up(60.5*M),false)                                              // touched half a minute ago: still waiting
  assert.equal(up(61.6*M),true)                                               // no touch for over a minute: the clock runs again
  const stuck = executor.runClock(10*M,f,0)
  for (let m=1;m<730;m++) { touch(m*M); assert.equal(stuck(m*M),false) }
  touch(730*M); assert.equal(stuck(730*M),true)                               // 12 hours of waiting is the end of it
})
test('a run over its limit is stopped, a run in a queue goes on, and the run is told where the wait file is',{timeout:60000},async t=>{
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(),'relay-run-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:200}))
  const js = path.join(dir,'fake.js'); const cmd = path.join(dir,process.platform==='win32'?'fake.cmd':'fake.sh')
  fs.writeFileSync(js,`const fs=require('fs');const f=process.env.RELAY_WAIT_FILE;const q=process.env.FAKE_QUEUE;if(q){fs.writeFileSync(f,'')}setTimeout(()=>{console.log('finished');process.exit(0)},q?4000:20000)`)
  fs.writeFileSync(cmd,process.platform==='win32'?`@node "${js}"\r\n`:`#!/bin/sh\nexec node "${js}"\n`); if (process.platform!=='win32') fs.chmodSync(cmd,0o755)
  // the real executor, with a log folder of its own instead of the app's
  const paths = require('../src/paths'), at = require.resolve('../src/executor'), was = paths.logsDir, had = require.cache[at]
  delete require.cache[at]; paths.logsDir = () => path.join(dir,'logs'); const real = require('../src/executor'); paths.logsDir = was; require.cache[at] = had
  const run = id => real.runTask({id,prompt:'x',mode:'fresh',maxMinutes:1/60},{command:cmd,cwd:dir,tickMs:100})
  const t0 = Date.now(), late = await run('limit-test')
  assert.equal(late.status,'failed'); assert.ok(Date.now()-t0<15000); assert.match(fs.readFileSync(late.logPath,'utf8'),/\[timeout\]/)
  process.env.FAKE_QUEUE='1'; t.after(()=>{delete process.env.FAKE_QUEUE})
  const queued = await run('queue-test')
  assert.equal(queued.status,'succeeded')
})
test('the CLI sets a limit and changes it later',t=>{
  const home = fs.mkdtempSync(path.join(require('os').tmpdir(),'relay-cli-'))
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}))
  const cli = (...a)=>require('child_process').spawnSync(process.execPath,[require.resolve('../scripts/relay.js'),...a],{
    encoding:'utf8',env:{...process.env,HOME:home,USERPROFILE:home,APPDATA:home,XDG_CONFIG_HOME:home}})
  const mk = (...x)=>cli('schedule','--prompt','p','--model','gpt-5.5','--effort','high','--at','+5m',...x,'--json')
  const id = JSON.parse(mk('--max-minutes','90').stdout).id
  const read = ()=>JSON.parse(cli('list','--json').stdout).find(x=>x.id===id).maxMinutes
  assert.equal(read(),90)
  assert.equal(cli('limit',id,'120').status,0); assert.equal(read(),120)
  for (const bad of ['0','721','abc','1.5']) { assert.notEqual(cli('limit',id,bad).status,0); assert.notEqual(mk('--max-minutes',bad).status,0) }
  assert.notEqual(cli('limit','nope','60').status,0); assert.equal(read(),120)
})
