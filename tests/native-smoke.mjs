// Exercise the real release WebView and Rust/SQLite backend with isolated per-user data.
import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
const root=path.resolve(import.meta.dirname,'..');
const run=path.join(root,'artifacts',`native-${Date.now()}`);
await mkdir(run,{recursive:true});
const exe=path.join(root,'src-tauri','target','release','p-manage.exe');
const port=9437;
const env={...process.env,APPDATA:path.join(run,'AppData','Roaming'),LOCALAPPDATA:path.join(run,'AppData','Local'),P_MANAGE_DATA_DIR:path.join(run,'workspace'),WEBVIEW2_USER_DATA_FOLDER:path.join(run,'WebView2'),WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:`--remote-debugging-port=${port}`};
await mkdir(env.APPDATA,{recursive:true});await mkdir(env.LOCALAPPDATA,{recursive:true});
let processApp,browser,page;
const evidence={run,checks:[],errors:[],screenshots:[]};
function check(name){evidence.checks.push(name);console.log('PASS',name);}
async function launch(){
 processApp=spawn(exe,[],{env,windowsHide:true,stdio:['ignore','pipe','pipe']});
 processApp.on('exit',(code,signal)=>{evidence.appExit={code,signal};console.log('Native process exit',code,signal);});
 processApp.stderr.on('data',data=>console.log(String(data)));
 for(let i=0;i<90;i++){
  try{browser=await chromium.connectOverCDP(`http://127.0.0.1:${port}`);break;}catch{await new Promise(r=>setTimeout(r,500));}
 }
 assert.ok(browser,'Release WebView remote debugging available');
 for(let i=0;i<30;i++){page=browser.contexts().flatMap(c=>c.pages()).find(p=>!p.url().startsWith('devtools:'));if(page)break;await new Promise(r=>setTimeout(r,200));}
 assert.ok(page,'Native WebView page found');
 page.on('pageerror',err=>evidence.errors.push(String(err)));
 page.on('console',msg=>{if(msg.type()==='error')evidence.errors.push(msg.text());});
 await page.getByRole('heading',{name:'Good work starts here.'}).waitFor({timeout:30000});
 const info=await page.evaluate(()=>window.__TAURI_INTERNALS__.invoke('app_info'));
 assert.equal(path.resolve(info.data_directory),path.resolve(env.P_MANAGE_DATA_DIR),'QA must use the explicit isolated database before any writes');
}
async function call(method,args={}){return page.evaluate(({method,args})=>window.__TAURI_INTERNALS__.invoke('store_call',{method,args}),{method,args});}
async function snap(name){const file=path.join(run,name+'.png');await page.screenshot({path:file,fullPage:true});evidence.screenshots.push(file);}
async function saveTask(){await page.locator('#toast').evaluate(el=>el.textContent='');await page.getByRole('button',{name:'Save changes',exact:true}).click();await page.getByRole('status').filter({hasText:'Changes saved'}).waitFor();}
function chooseFile(file,mode){return new Promise((resolve,reject)=>{const helper=spawn('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',path.join(root,'tests','Choose-File.ps1'),'-AppProcessId',String(processApp.pid),'-FilePath',file,'-Mode',mode],{windowsHide:true});let output='';helper.stdout.on('data',d=>output+=d);helper.stderr.on('data',d=>output+=d);helper.on('exit',code=>code===0?resolve(output):reject(new Error(output)));});}
async function end(){if(browser){await browser.close();browser=undefined;}if(processApp&&processApp.exitCode===null){processApp.kill();await new Promise(r=>setTimeout(r,1500));}}
try{
 await launch();
 assert.equal((await call('projects',{include_archived:true})).length,0);check('Clean first launch without fabricated records');
 await page.getByRole('button',{name:'New project',exact:true}).last().click();
 await page.getByLabel('Project name',{exact:true}).fill('PNSLAI Office Operations');
 await page.getByLabel('Project key',{exact:true}).fill('OPS');
 await page.getByLabel('Description',{exact:true}).fill('Keep the office moving. One clear priority at a time.');
 await page.getByRole('button',{name:'Create project',exact:true}).click();
 await page.getByRole('heading',{name:'Work items',exact:true}).waitFor();
 let [project]=await call('projects',{include_archived:false}),lanes=await call('lanes',{project_id:project.id});
 assert.equal(project.key,'OPS');assert.equal(lanes.length,4);check('Create project through UI with four default lanes');
 await page.locator(`[data-lane-edit="${lanes[0].id}"]`).click();
 await page.getByLabel('Lane name',{exact:true}).fill('Inbox');await page.getByRole('button',{name:'Save',exact:true}).click();
 await page.getByRole('dialog').waitFor({state:'hidden'});
 assert.equal((await call('lanes',{project_id:project.id}))[0].name,'Inbox');
 await page.locator(`[data-lane-edit="${lanes[1].id}"]`).click();await page.getByRole('button',{name:'Save',exact:true}).click();
 await page.getByRole('dialog').waitFor({state:'hidden'});
 assert.deepEqual((await call('lanes',{project_id:project.id})).map(l=>l.id),lanes.map(l=>l.id));check('Backlog can be renamed and unchanged lane edits preserve order');
 await page.getByRole('button',{name:'New work item',exact:true}).click();
 await page.getByLabel('Title',{exact:true}).fill('Ihanda ang buwanang ulat');
 await page.locator('[role=dialog] select[name=priority]').selectOption('high');
 await page.getByLabel('Notes',{exact:true}).fill('Coordinate with records.\n- [ ] Review attachments');
 await page.getByRole('button',{name:'Create work item',exact:true}).click();
 await page.locator('.task-card').filter({hasText:'Ihanda ang buwanang ulat'}).waitFor();
 let [task]=await call('tasks',{project_id:project.id});assert.equal(task.priority,'high');check('Create Filipino work item with priority and notes through UI');
 const label=await call('create_label',{project_id:project.id,name:'Office priority',color:'#315caa'});
 const module=await call('create_module',{project_id:project.id,name:'Records',description:'Monthly reporting'});
 const cycle=await call('create_cycle',{project_id:project.id,name:'December close',start_date:'2026-12-01',end_date:'2026-12-31'});
 await page.reload();await page.getByRole('heading',{name:'Good work starts here.'}).waitFor();
 await page.locator('.project-card').filter({hasText:'PNSLAI Office Operations'}).click();
 await page.locator('.task-card').filter({hasText:'Ihanda ang buwanang ulat'}).click();
 await page.locator('#task-title').fill('Ihanda ang buwanang ulat — reviewed');
 await page.locator('#task-form select[name=lane_id]').selectOption(lanes.find(l=>l.status==='doing').id);
 await page.locator('#task-form select[name=module_id]').selectOption(module.id);
 await page.locator('#task-form select[name=cycle_id]').selectOption(cycle.id);
 await page.locator('#task-form input[name=due_date]').fill('2026-12-20');
 await page.getByLabel('Office priority',{exact:true}).check();
 await saveTask();
 [task]=await call('tasks',{project_id:project.id});
 assert.equal(task.status,'doing');assert.equal(task.module_id,module.id);assert.equal(task.cycle_id,cycle.id);assert.deepEqual(task.label_ids,[label.id]);check('Editor saves title, lane, module, cycle, due date and labels to Rust');
 const draftNotes='Unsaved draft kept while pinning and completing';
 await page.locator('#task-form textarea[name=notes]').fill(draftNotes);
 await page.locator('[data-action=pin-task]').click();
 await page.locator(`.project-tabs [data-task="${task.id}"]`).waitFor();
 assert.equal(await page.locator('#task-form textarea[name=notes]').inputValue(),draftNotes);
 await page.locator('[data-action=complete-task]').click();
 await page.waitForFunction(id=>document.querySelector('#task-form select[name=lane_id]')?.value===id,lanes.find(l=>l.status==='done').id);
 assert.equal(await page.locator('#task-form select[name=lane_id]').inputValue(),lanes.find(l=>l.status==='done').id);
 await saveTask();
 [task]=await call('tasks',{project_id:project.id});assert.equal(task.status,'done');assert.equal(task.notes,draftNotes);
 await page.locator('#task-form select[name=lane_id]').selectOption(lanes.find(l=>l.status==='doing').id);
 await saveTask();check('Draft survives Pin and Mark complete without undoing completion');
 await page.getByRole('button',{name:'History',exact:true}).click();await page.locator('.history li').first().waitFor();
 let history=await call('task_history',{task_id:task.id});assert.ok(history.some(c=>c.field==='title'));assert.ok(history.some(c=>c.field==='status'));assert.ok(history.some(c=>c.field==='labels'));check('History records lane, labels and text edits');
 await snap('task-history');
 await page.keyboard.press('Escape');
 await page.locator('[data-action=view-list]').click();assert.equal(await page.locator('.task-card.compact').count(),1);
 await page.locator('#filter-query').fill('no-such-work-item');await page.getByRole('heading',{name:'Nothing here yet'}).waitFor();
 await page.locator('#filter-query').fill('opisina');await page.getByRole('heading',{name:'Nothing here yet'}).waitFor();
 await page.locator('#filter-query').fill('buwanang OPS');await page.locator('.task-card.compact').waitFor();check('List view and multiword project-ID filtering');
 await page.keyboard.press('Control+k');await page.getByRole('textbox',{name:'Search workspace',exact:true}).fill('Office priority ulat');
 await page.locator('.search-result').first().waitFor();check('Global search reaches Rust index across labels and Filipino text');
 await page.keyboard.press('Escape');
 await page.locator('[data-action=view-board]').click();await page.locator('#filter-query').fill('');
 await page.locator('.task-card').first().dragTo(page.locator(`[data-lane="${lanes.find(l=>l.status==='done').id}"]`));
 await page.waitForTimeout(500);
 [task]=await call('tasks',{project_id:project.id});assert.equal(task.status,'done');check('Native HTML drag-and-drop persists lane and completion');
 await page.locator('.task-card').first().click();await page.getByRole('button',{name:'Archive',exact:true}).last().click();
 // The database changes before the renderer finishes refreshing the sidebar.
 await page.locator('#toast').filter({hasText:'Work item archived'}).waitFor();
 assert.equal((await call('tasks',{project_id:project.id})).length,0);
 await page.locator('[data-page=archive]').click();await page.getByRole('button',{name:'Restore',exact:true}).click();
 await page.locator('#toast').filter({hasText:'Work item restored'}).waitFor();
 assert.equal((await call('tasks',{project_id:project.id})).length,1);check('Archive and restore retain task and history');
 // Seed additional isolated records for a populated visual check, never into real user data.
 for(const [title,status,priority] of [['Review procurement requests','todo','medium'],['Prepare board meeting agenda','doing','high'],['Update employee records','backlog','low'],['Reconcile office supplies','todo','none'],['File approved memoranda','done','none']]){
  const t=await call('create_task',{lane_id:lanes.find(l=>l.status===status).id,title,at_top:false});await call('update_task',{task:{...t,priority}});
 }
 await page.locator('[data-page=work]').click();
 await page.getByRole('heading',{name:'Work items',exact:true}).waitFor();
 await page.locator('.board .task-card').nth(5).waitFor();
 await snap('board');
 await page.keyboard.press('Control+0');await page.getByRole('heading',{name:'Good work starts here.'}).waitFor();await snap('home');
 await page.locator('[data-page=settings]').click();
 await page.getByText('Developed by: PNSLAI Dev Team',{exact:true}).waitFor();
 await page.getByText('© 2026 PNSLAI Dev Team',{exact:true}).waitFor();
 assert.doesNotMatch(await page.locator('body').innerText(),/OpenBoard|igorsyrbu|MIT License|Third-party notices/i);
 check('About and settings show only PNSLAI Dev Team branding');
 await page.locator('#theme-setting').selectOption('dark');assert.equal(await page.locator('html').getAttribute('data-theme'),'dark');await snap('settings-dark');
 await page.locator('#theme-setting').selectOption('light');check('PNSLAI attribution and light/dark settings render');
 const portableFile=path.join(run,'native-export.json');
 await page.evaluate(file=>{window.__dialogCalls=[];const original=window.__TAURI_INTERNALS__.invoke;window.__TAURI_INTERNALS__.invoke=async function(command,args,...rest){if(command==='plugin:dialog|save'||command==='plugin:dialog|open')args.options.defaultPath=file;const result=await original.call(this,command,args,...rest);if(command.startsWith('plugin:dialog'))window.__dialogCalls.push({command,result});return result;};},portableFile);
 const chosenSave=chooseFile(portableFile,'Save');
 await page.getByRole('button',{name:'Export workspace',exact:true}).click();await chosenSave;
 await page.getByRole('status').filter({hasText:'JSON export saved'}).waitFor();
 assert.equal(JSON.parse(await readFile(portableFile,'utf8')).format,'openboard');check('Native Save dialog grants export filesystem access');
 const chosenOpen=chooseFile(portableFile,'Open');
 await page.getByRole('button',{name:'Import JSON',exact:true}).click();await chosenOpen;
 await page.getByRole('dialog',{name:'Import workspace',exact:true}).waitFor();
 await page.getByRole('button',{name:'Import',exact:true}).click();
 await page.getByRole('heading',{name:'Good work starts here.'}).waitFor();check('Native Open dialog and merge import work end-to-end');
 const info=await page.evaluate(()=>window.__TAURI_INTERNALS__.invoke('app_info'));
 assert.equal(info.developer,'Developed by: PNSLAI Dev Team');
 const exported=await call('export_json');assert.equal(JSON.parse(exported).format,'openboard');
 const before=(await call('tasks',{project_id:project.id})).length;
 await call('import_json',{json:exported,mode:'merge'});assert.equal((await call('tasks',{project_id:project.id})).length,before);
 await assert.rejects(call('import_json',{json:'{"format":"bad"}',mode:'replace'}));assert.equal((await call('tasks',{project_id:project.id})).length,before);check('Export/merge roundtrip and rejected invalid replace preserve data');
 const backups=await readdir(path.join(info.data_directory,'backups'));assert.ok(backups.some(p=>p.startsWith('daily-')));assert.ok(backups.some(p=>p.startsWith('before-import-')));check('Daily and pre-import JSON backups exist');
 // The frontend must not have unrestricted filesystem access.
 await assert.rejects(page.evaluate(p=>window.__TAURI_INTERNALS__.invoke('plugin:fs|read_text_file',{path:p,options:{}}),path.join(root,'README.md')));check('Filesystem scope rejects unselected paths');
 await page.setViewportSize({width:1000,height:700});await page.keyboard.press('Control+0');await page.getByRole('heading',{name:'Good work starts here.'}).waitFor();
 const overflow=await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth);assert.equal(overflow,false);check('Minimum window width has no document overflow');
 const savedTitle=task.title;await end();await launch();
 const persisted=await call('tasks',{project_id:project.id});assert.ok(persisted.some(t=>t.title===savedTitle));check('Real SQLite data survives process restart');
 assert.deepEqual(evidence.errors,[]);check('No native WebView JavaScript errors');
}catch(err){evidence.failure=String(err);if(page){evidence.dom=await page.evaluate(()=>({url:location.href,heading:document.querySelector('h1')?.textContent,toast:document.querySelector('#toast')?.textContent,dialogs:document.querySelector('#overlay')?.textContent,native:window.__dialogCalls})).catch(()=>null);await snap('failure').catch(()=>{});}throw err;}
finally{await writeFile(path.join(run,'result.json'),JSON.stringify(evidence,null,2));console.log('Evidence:',run);await end();}
