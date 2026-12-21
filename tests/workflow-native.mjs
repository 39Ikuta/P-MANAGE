// Run after building the Windows desktop binary. All data and browser state are isolated.
import { chromium, expect } from '@playwright/test'
import { spawn } from 'node:child_process'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { setTimeout as wait } from 'node:timers/promises'

const root=path.resolve(import.meta.dirname,'..')
const dir=path.join(root,'artifacts','jira-workflow','root',randomUUID())
const live=process.env.WORKFLOW_EXE||path.join(root,'src-tauri','target','release','p-manage.exe')
const previous=process.env.WORKFLOW_PREVIOUS
const errors=[]
let app, browser, page
const q=s=>page.locator(s)
const btn=name=>page.getByRole('button',{name,exact:true})
const card=name=>q('.task-card').filter({hasText:name})
const project=()=>q('.project-nav[data-project]').filter({hasText:'Monthly close'}).click()
const work=async()=>{await project();await card('File statements').waitFor()}
const state=async()=>page.evaluate(async()=>{
 const call=(method,args)=>window.__TAURI_INTERNALS__.invoke('store_call',{method,args})
 const [p]=await call('projects',{include_archived:false})
 return await call('workspace',{project_id:p.id})
})
async function start(exe){
 const listener=createServer()
 listener.listen(0,'127.0.0.1')
 await once(listener,'listening')
 const port=listener.address().port
 listener.close()
 await once(listener,'close')
 const env={...process.env,APPDATA:path.join(dir,'roaming'),LOCALAPPDATA:path.join(dir,'local'),
 P_MANAGE_DATA_DIR:dir,WEBVIEW2_USER_DATA_FOLDER:path.join(dir,'webview'),
 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:'--remote-debugging-port='+port}
 await Promise.all([env.APPDATA,env.LOCALAPPDATA].map(name=>mkdir(name,{recursive:true})))
 app=spawn(exe,[],{env,windowsHide:true,stdio:'ignore'})
 app.on('error',err=>errors.push(err.message))
 for(let n=0;n<80&&!browser;n++){
  if(app.exitCode!==null)throw Error('Test process exited. Close any running copy before running desktop tests.')
  try{browser=await chromium.connectOverCDP('http://127.0.0.1:'+port,{timeout:1200})}catch{await wait(400)}
 }
 assert(browser)
 const ctx=browser.contexts()[0]
 page=ctx.pages()[0]??await ctx.waitForEvent('page')
 page.setDefaultTimeout(12000)
 page.on('pageerror',e=>errors.push(e.message))
 await page.getByRole('heading',{name:'Good work starts here.'}).waitFor()
 const info=await page.evaluate(()=>window.__TAURI_INTERNALS__.invoke('app_info'))
 assert.equal(path.resolve(info.data_directory),dir)
 console.log('Isolated release',info.version)
}
async function end(){
 await browser?.close().catch(()=>{})
 browser=undefined
 if(app&&app.exitCode===null){const exited=once(app,'exit');app.kill();await exited}
 await wait(500)
}
async function profile(name){
 await q('.nav[data-page=settings]').click()
 await q('#display-name').fill(name)
 await q('#display-name').blur()
 await work()
}
const shot=name=>page.screenshot({path:path.join(dir,name+'.png')})
const reviewSecret='test only '+randomUUID()
console.log(dir)
try {
 await start(previous||live)
 await btn('New project').last().click()
 await page.getByLabel('Project name',{exact:true}).fill('Monthly close')
 await page.getByLabel('Project key',{exact:true}).fill('FIN')
 await btn('Create project').click()
 await page.getByRole('heading',{name:'Work items',exact:true}).waitFor()
 for(const title of ['Balance ledger','File statements']){
   await btn('New work item').click()
   await page.getByLabel('Title',{exact:true}).fill(title)
   await btn('Create work item').click()
   await card(title).waitFor()
 }
 if(previous){
   await end()
   await start(live)
   const backup=(await readdir(path.join(dir,'backups'))).find(n=>n.startsWith('before-workspace-v12-'))
   assert(backup)
   assert.equal((await readFile(path.join(dir,'backups',backup))).readUInt32BE(60),11)
   await work()
   await card('Balance ledger').waitFor()
   console.log('PASS v11 upgrade and automatic backup')
 }
 await q('#project-view').selectOption('people')
 for(const name of ['Casey','Alex']){
   await page.getByLabel('Member name').fill(name)
   await btn('Add member').click()
   await q('.space-members li').filter({hasText:name}).waitFor()
 }
 await q('.wf-enroll [name=review_name]').selectOption('Alex')
 for(const key of ['password','confirm'])await q('.wf-enroll [name='+key+']').fill(reviewSecret)
 await q('.wf-enroll button').click()
 await expect(q('.wf-enroll')).toContainText('Enrolled · Alex',{timeout:15000})
 await profile('Casey')
 await card('File statements').click()
 await q('.wf-editor [name=assignee]').selectOption('Casey')
 await q('.wf-editor summary').click()
 await q('.wf-editor [name=blockers]').check()
 await q('.wf-editor [name=reviewer]').selectOption('Alex')
 await q('.wf-editor [data-wf-save]').click()
 await expect(q('.wf-state')).toContainText('Awaiting approval')
 await expect(q('.wf-links')).toContainText('Balance ledger')
 await shot('pending')
 const [[id,request]]=Object.entries((await state()).workflows)
 assert.equal(request.assignee,'Casey')
 assert.equal(request.blockers.length,1)
 await btn('Mark complete').click()
 await expect(q('#toast')).toContainText(/approv/i)
 assert.equal((await state()).workflows[id].state,'pending')
 await q('#close-detail').click()
 console.log('PASS owner, blocker, independent approval and prohibited completion')
 await q('.wf-filter [name=scope]').selectOption('mine')
 await expect(q('.task-card')).toHaveCount(1)
 await q('.wf-filter summary').click()
 await q('.wf-filter [name=viewName]').fill('My filing')
 await q('[data-wf-store]').click()
 await q('.wf-filter [data-wf-reset]').click()
 await expect(q('.task-card')).toHaveCount(2)
 await page.reload()
 await work()
 await q('.wf-filter [name=saved]').selectOption('My filing')
 await expect(q('.task-card')).toHaveCount(1)
 await q('.wf-filter [name=scope]').selectOption('blocked')
 await expect(card('File statements')).toHaveCount(1)
 await shot('blocked')
 await q('.wf-filter [data-wf-reset]').click()
 await card('Balance ledger').click()
 await btn('Mark complete').click()
 await expect(q('#toast')).toContainText('Marked complete')
 if(await q('#close-detail').isVisible())await q('#close-detail').click()
 await q('.wf-filter [name=scope]').selectOption('blocked')
 await expect(q('.task-card')).toHaveCount(0)
 await q('.wf-filter [data-wf-reset]').click()
 console.log('PASS saved My work after reload and resolved blocker')
 await profile('Alex')
 await card('File statements').click()
 const decide=async (password,positive)=>{
   await q('.wf-editor [name=reason]').fill(positive?'Reconciled':'Please review')
   await q('.wf-editor [name=review_password]').fill(password)
   await q(positive?'[data-wf-approve]':'[data-wf-reject]').click()
 }
 await decide('wrong password',true)
 await expect(q('.wf-message')).toContainText(/password/i,{timeout:12000})
 await decide(reviewSecret,false)
 await expect(q('.wf-state')).toContainText('Changes requested')
 await profile('Casey')
 await card('File statements').click()
 await q('[data-wf-save]').click()
 await expect(q('.wf-state')).toContainText('Awaiting approval')
 await profile('Alex')
 await card('File statements').click()
 await decide(reviewSecret,true)
 await expect(q('.wf-state')).toContainText('Approved')
 await btn('Mark complete').click()
 await expect.poll(async()=>page.evaluate(async id=>{
   const rows=await window.__TAURI_INTERNALS__.invoke('store_call',{method:'task_history',args:{task_id:id}})
   return rows.some(r=>r.field==='status'&&r.new_value==='Done')
 },id)).toBe(true)
 await page.reload()
 await work()
 await card('File statements').click()
 await btn('History').click()
 const row=q('.history li').filter({hasText:'Reconciled'}).first()
 await expect(row).toContainText('Alex')
 await expect(row).toContainText('Pending')
 await expect(row).toContainText('Approved')
 await shot('history')
 assert.deepEqual(errors,[])
 console.log('PASS credential check, rejection, resubmission, approval, completion and unified history')
} catch(err){
 if(page&&!page.isClosed()){
   await shot('error').catch(()=>{})
   console.error(await q('body').innerText().then(t=>t.slice(-650)).catch(()=>''),errors)
 }
 throw err
}finally{await end()}
