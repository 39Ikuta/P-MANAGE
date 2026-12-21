// Paired runs require loopback-qa + tauri/custom-protocol. PMT_PUBLIC=1 tests only
// the release build on a machine with no eligible private adapters.
// No private network, account, production workspace or firewall rule required.
import { chromium, expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import { mkdir, writeFile, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
const root=path.resolve(import.meta.dirname,'..');
const run=path.join(root,'artifacts','pair-'+Date.now());
const publicCheck=process.env.PMT_PUBLIC==='1';
const routedPair=process.env.PMT_ROUTED==='1'&&!publicCheck;
const clients=[];
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const steps=[],errors=[];
function ok(step){steps.push(step);console.log('PASS',step)}
async function start(tag,port,exe){
 const folder=path.join(run,tag);
 await mkdir(folder,{recursive:true});
 const env={...process.env,P_MANAGE_DATA_DIR:folder,WEBVIEW2_USER_DATA_FOLDER:path.join(folder,'wv'),
 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:'--remote-debugging-port='+port+' --disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows'};
 if(routedPair) env.PMT_QA_SUBNET=tag;
 const proc=spawn(exe??path.join(root,'src-tauri','target',publicCheck?'release':'debug','p-manage.exe'),[],{env,windowsHide:true,stdio:'ignore'});
 const client={proc,tag};clients.push(client);
 for(let i=0;i<120;i++){
  if(proc.exitCode!==null)throw new Error('Process exited '+proc.exitCode);
  try{client.browser=await chromium.connectOverCDP('http://127.0.0.1:'+port,{timeout:1500});break}catch{await wait(350)}
 }
 assert.ok(client.browser);
 const ctx=client.browser.contexts()[0];
 const p=client.page=ctx.pages()[0]??await ctx.waitForEvent('page');
 p.on('pageerror',e=>errors.push(e.message));
 p.setDefaultTimeout(20000);
 await p.waitForFunction(()=>!!window.__TAURI_INTERNALS__?.invoke);
 const info=await p.evaluate(()=>window.__TAURI_INTERNALS__.invoke('app_info'));
 assert.equal(path.resolve(info.data_directory),folder);
 assert.deepEqual((await cmd(p,'networks')).networks,publicCheck||process.env.PMT_QA_PUBLIC?[]:[routedPair&&tag==='guest'?'127.0.0.129':'127.0.0.1']);
 return p;
}
async function close(c){
 await c.browser?.close().catch(()=>{});
 if(c.proc.exitCode===null)c.proc.kill();
}
function cmd(p,action,extra={}){return p.evaluate(request=>window.__TAURI_INTERNALS__.invoke('together',{request}),{action,...extra})}
function db(p,method,args={}){return p.evaluate(payload=>window.__TAURI_INTERNALS__.invoke('store_call',payload),{method,args})}
const btn=(p,key)=>p.locator('#together [data-do="'+key+'"]').first();
async function credentials(p,form,name){
 await expect(p.locator(form+' [name=name]')).toHaveValue('');
 await p.fill(form+' [name=name]',name);
 await p.fill(form+' [name=password]','Test-only passphrase 129!');
 await p.click(form+' [type=submit]');
}
const card=(p,title)=>p.locator('#tg-board [data-card]').filter({hasText:title});
const snap=async(p,tag)=>p.screenshot({path:path.join(run,tag+'.png')});
async function saveAttachment(to,receive,destination){
   const chooser=spawn('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',path.join(root,'tests','Choose-File.ps1'),
    '-AppProcessId',String(clients.find(c=>c.page===to).proc.pid),'-FilePath',destination,'-Mode','Save'],{windowsHide:true,stdio:'inherit'});
   await Promise.all([new Promise((resolve,reject)=>chooser.once('exit',code=>code?reject(new Error('Save dialog failed '+code)):resolve())),receive.click()]);
   await expect(to.locator('#tg-chat-status')).toHaveText('File saved.',{timeout:20000});
}
const attachmentBytes=Buffer.from('Linked to Order supplies.\n');
async function verifyOffline(page,role){
 assert.equal((await cmd(page,'status')).mode,'idle');
 const list=await cmd(page,'offline_list');
 assert.equal(list.length,1);
 assert.equal(list[0].host,role==='host');
 const bubble=page.locator('#tg-chat-toggle');
 await expect(bubble).toHaveCount(1);
 await bubble.click();
 const picker=page.locator('#tg-chat-conversations');
 await expect(picker).toBeEnabled();
 await picker.selectOption({index:1});
 await expect(page.locator('#tg-chat-text')).toBeHidden();
 await expect(page.locator('#tg-chat-log')).toContainText('History item 100');
 await page.click('#tg-chat-earlier');
 const log=page.locator('#tg-chat-log');
 await expect(log.locator('article')).toHaveCount(105);
 await expect(log).toContainText('Please check the delivery list.');
 const receive=log.locator('article').filter({hasText:'packing.txt'}).locator('[data-download]');
 const destination=path.join(run,role+'-offline.txt');
 await saveAttachment(page,receive,destination);
 assert.deepEqual(await readFile(destination),attachmentBytes);
 const large=log.locator('article').filter({hasText:'monthly-report.bin'}).locator('[data-download]');
 const binary=path.join(run,role+'-offline.bin');
 await saveAttachment(page,large,binary);
 assert.deepEqual(await readFile(binary),await readFile(path.join(run,'saved-monthly-report.bin')));
 await page.locator('#tg-chat').screenshot({path:path.join(run,role+'-offline.png')});
 await bubble.click();
 await expect(page.locator('#tg-chat')).toBeHidden();
 await assert.rejects(cmd(page,'offline_chat',{id:list[0].id,op:{kind:'chat',text:'blocked'}}));
 ok(role+' retrieved full offline history plus task and multi-chunk files after restart with no session');
}
async function verifySavedChat(host,project_id,previous){
 await close(clients[1]);await wait(900);
 const guest=await start('guest',9465);
 await verifyOffline(host,'host');
 await verifyOffline(guest,'guest');
 await host.click('[data-page=cycles]');
 await expect(host.locator('[data-gantt]')).toHaveCount(2);
 await host.locator('[data-gantt]').filter({hasText:'Order supplies'}).click();
 await expect(host.locator('#local-files')).toContainText('packing.txt');
 await host.click('#close-detail');
 await host.click('[data-page=overview]');
 await expect(host.locator('.db-metrics dd').first()).toHaveText('2');
 ok('Regular Cycles opens offline item with attachment and Overview reflects both tasks');
 const password='Changed session secret 19!';
 for(const [page,form,name] of [[host,'host','Anna'],[guest,'join','Benny']]){
   await page.click('[data-action=together]');
   await btn(page,form+'-form').click();
   const selector='#tg-'+form;
   if(form==='host') await page.selectOption(selector+' [name=project_id]',project_id);
   if(process.env.PMT_QA_PUBLIC) await page.check(selector+' [name=trust]');
   if(form==='join'){
     await page.fill(selector+' [name=invite]',(await cmd(host,'status')).invite);
     await expect(page.locator('#tg-route')).toContainText(routedPair?'private invite':'Local connection selected');
   }
   await page.fill(selector+' [name=name]',name);
   await page.fill(selector+' [name=password]',password);
   await page.click(selector+' [type=submit]');
   if(form==='host') await btn(host,'copy-invite').waitFor();
 }
 await btn(host,'approve').waitFor();
 for(const p of [host,guest]) assert.equal((await cmd(p,'status')).chat,undefined);
 await btn(host,'approve').click();
 await card(guest,'Friday report signed').waitFor();
 for(const p of [host,guest]){
   const feed=(await cmd(p,'status')).chat;
   assert.ok(feed.saved && feed.more && feed.messages.length===100 && feed.messages.every(m=>m.restored));
   assert.notEqual(feed.epoch,previous.epoch);
   await assert.rejects(cmd(p,'chat',{op:{kind:'file_read',id:previous.messages[3].id,epoch:previous.epoch,offset:0}}),/ended/);
   await expect(p.locator('#tg-chat-toggle')).toHaveText('Chat');
   await p.click('#tg-chat-toggle');
   await expect(p.locator('#tg-chat-title')).toHaveText('Project chat');
   await p.click('#tg-chat-earlier');
   const log=p.locator('#tg-chat-log');
   await expect(log.locator('article[data-restored=true]')).toHaveCount(105);
   await expect(log.locator('article strong').first()).toHaveText('Ana');
   await expect(log.locator('article strong').nth(1)).toHaveText('Ben');
   await expect(log).toContainText('Please check the delivery list.');
   await expect(log).not.toContainText('cancelled.bin');
   await expect(p.locator('#tg-chat-earlier')).toBeHidden();
   await expect(log.locator('[data-download]')).toHaveCount(3);
 }
 ok('Both apps restarted, changed password and names, new approval, restored original authors and files beyond the latest 100 without unread badges');
 await guest.locator('#tg-chat-text').fill('Back online');
 await guest.locator('#tg-chat-text').press('Enter');
 await expect(host.locator('#tg-chat-log article')).toHaveCount(106);
 await expect(host.locator('#tg-chat-log article').last()).toContainText('Benny');
 for(const [to,name] of [[guest,'monthly-report.bin'],[host,'delivery-list.csv']]){
   const destination=path.join(run,'restored-'+name);
   const receive=to.locator('#tg-chat-log article').filter({hasText:name}).locator('[data-download]');
   await saveAttachment(to,receive,destination);
   assert.deepEqual(await readFile(destination),await readFile(path.join(run,'saved-'+name)));
 }
 await guest.locator('#tg-chat').screenshot({path:path.join(run,'restored.png')});
 ok('Verified restored attachments through native Save dialogs byte for byte and continued the existing conversation');
 await cmd(host,'end');
 for(const p of [host,guest]) await p.locator('#together').waitFor({state:'detached'});
}
async function exerciseChat(host,guest){
 const toggle=p=>p.locator('#tg-chat-toggle');
 const msg=p=>p.locator('#tg-chat-text');
 const log=p=>p.locator('#tg-chat-log');
 const open=async p=>{
  await toggle(p).click();
  await expect(p.locator('#tg-chat-file')).toBeEnabled();
 };
 await open(host);
 await msg(host).fill('Please check the delivery list.');
 await msg(host).press('Enter');
 await expect(toggle(guest)).toHaveText('Chat (1)');
 await open(guest);
 await expect(log(guest)).toContainText('Please check the delivery list.');
 await msg(guest).fill('I’ll check <supplies> on Friday.');
 await guest.click('#tg-chat-send');
 await expect(log(host)).toContainText('I’ll check <supplies> on Friday.');
 await expect(log(host).locator('supplies')).toHaveCount(0);
 const feed=(await cmd(host,'status')).chat;
 assert.equal(feed.messages.length,2);
 assert.deepEqual(feed.messages.map(m=>m.author),['Ana','Ben']);
 await assert.rejects(cmd(guest,'chat',{op:{kind:'chat',epoch:'wrong',text:'bad'}}),/ended/);
 ok('Two-way attributed chat, unread count, literal markup and stale conversation rejection');
 const transfer=async(from,to,name,bytes)=>{
   const picker=from.locator('#tg-chat-file');
   await picker.setInputFiles({name,mimeType:'application/octet-stream',buffer:bytes});
   await from.click('#tg-chat-share');
   const receive=log(to).locator('article').filter({hasText:name}).locator('[data-download]');
   await expect(receive).toBeVisible({timeout:25000});
   const id=await receive.getAttribute('data-download');
   await assert.rejects(cmd(from,'chat',{op:{kind:'file_read',epoch:feed.epoch,id,offset:0}}),/unavailable/);
   const destination=path.join(run,'saved-'+name);
   assert.ok(!(await readdir(run)).includes('saved-'+name));
   await saveAttachment(to,receive,destination);
   const saved=await readFile(destination);
   assert.ok(bytes.equals(saved),'Downloaded file differs from selected bytes');
 };
 await transfer(host,guest,'delivery-list.csv',Buffer.from('item,quantity\r\nPens,12\r\nPaper,4\r\n'));
 const binary=Buffer.alloc(420123);
 for(let i=0;i<binary.length;i++) binary[i]=i%251;
 await transfer(guest,host,'monthly-report.bin',binary);
 await guest.locator('#tg-chat').screenshot({path:path.join(run,'chat-panel.png')});
 await snap(guest,'chat-and-files');
 await guest.locator('#tg-chat-file').setInputFiles({name:'cancelled.bin',mimeType:'application/octet-stream',buffer:Buffer.alloc(2*1024*1024,32)});
 await guest.click('#tg-chat-share');
 await guest.locator('#tg-chat-cancel').click();
 await expect(guest.locator('#tg-chat-status')).toContainText('Transfer cancelled');
 await expect(log(host)).not.toContainText('cancelled.bin');
 ok('Cancelling an upload keeps it out of the recipient conversation');
 ok('Native file chooser saves in both directions including a 3-chunk binary file, byte-for-byte verification and recipient-only reads');
 await guest.locator('#tg-chat-file').setInputFiles({name:'unsafe.exe',mimeType:'application/octet-stream',buffer:Buffer.from('test')});
 await guest.click('#tg-chat-share');
 await expect(guest.locator('#tg-chat-status')).toContainText('safe filename');
 await guest.locator('#tg-chat-file').setInputFiles([]);
 await expect(log(host)).not.toContainText('unsafe.exe');
 for(const page of [host,guest]){
  const state=await cmd(page,'status');
  assert.equal(state.chat.messages.length,4);
  for(const payload of [JSON.stringify(state.snapshot),await db(page,'export_json')]){
    assert.ok(!payload.includes('delivery-list.csv')&&!payload.includes('Please check the delivery list.'));
  }
  await toggle(page).click();
 }
 ok('Executable refused and session messages and filenames absent from the project snapshot and export');
}
async function chooseDelete(p,button,choice){
 const proc=spawn('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',path.join(root,'tests','Confirm-Deletion.ps1'),
 '-AppProcessId',String(clients.find(c=>c.page===p).proc.pid),'-Choice',choice],{windowsHide:true,stdio:'inherit'});
 await Promise.all([new Promise((resolve,reject)=>proc.once('exit',code=>code?reject(new Error('Confirmation failed '+code)):resolve())),button.click()]);
}
async function verifyBackup(p,project_id){
 const dir=path.join(run,'host','backups');
 const names=(await readdir(dir)).filter(n=>n.startsWith('before-delete-'));
 assert.equal(names.length,1);
 const json=await readFile(path.join(dir,names[0]),'utf8');
 assert.ok(!json.includes('UNSHARED-CANARY'));
 assert.deepEqual((await db(p,'projects',{include_archived:true})).map(x=>x.name),['UNSHARED-CANARY']);
 await db(p,'import_json',{json,mode:'merge'});
 const ws=await db(p,'workspace',{project_id});
 assert.equal(ws.notes[0].body,'Meet Friday');
 assert.ok(Object.values(ws.creators).includes('Ben'));
 ok('Confirmed project deletion, unrelated space retained and scoped backup restored via Merge');
}
console.log(run);
try{
 let legacy,previousVersion;
 if(publicCheck&&process.env.PMT_PREVIOUS_EXE){
   const previous=await start('host',9464,process.env.PMT_PREVIOUS_EXE);
   previousVersion=await previous.evaluate(async()=>(await window.__TAURI_INTERNALS__.invoke('app_info')).version);
   assert.ok(['0.3.0','0.4.7','0.4.8'].includes(previousVersion));
   legacy=await db(previous,'create_project',{name:'Upgrade fixture'});
   const [lane]=await db(previous,'lanes',{project_id:legacy.id});
   await db(previous,'create_task',{lane_id:lane.id,title:'Existing item',at_top:false});
   await close(clients[0]);await wait(1500);
 }
 const a=await start('host',9461);
 if(publicCheck){
   if(legacy){
     const id=legacy.id;
     assert.equal((await db(a,'tasks',{project_id:id}))[0].title,'Existing item');
     await a.click('.project-nav[data-project="'+id+'"]');
     const previousSchema={'0.3.0':8,'0.4.7':9,'0.4.8':10}[previousVersion];
     await expect(a.locator('.task-card .task-author')).toHaveText(previousSchema>=9?'Created by Local user':'Created by Unknown');
     const backups=path.join(run,'host','backups');
     const files=(await readdir(backups)).filter(n=>n.startsWith('before-workspace-v'+(previousSchema+1)+'-'));
     assert.equal(files.length,1);
     const backup=await readFile(path.join(backups,files[0]));
     assert.equal(backup.readUInt32BE(60),previousSchema);
     assert.ok(backup.includes('Existing item'));
     await a.click('.nav[data-page=settings]');
     await a.fill('#display-name','Marie');await a.locator('#display-name').blur();
     await a.click('.project-nav[data-project="'+id+'"]');
     await a.click('[data-ws=notes]');
     await a.fill('textarea[name=workspace_note]','Signed off');
     await a.click('[data-ws=save]');
     await expect(a.locator('.ws-note .ws-byline')).toContainText('Marie');
     await a.reload();await a.click('.project-nav[data-project="'+id+'"]');
     await a.click('[data-ws=notes]');
     await expect(a.locator('.ws-note')).toContainText('Signed off');
     ok('Real '+previousVersion+' upgrade, pre-upgrade SQLite copy, preserved creator and local note attribution');
     await a.click('[data-page=triage]');
     await a.click('[data-triage-open]');
     const form=a.locator('#triage-dialog');
     await form.locator('[name=category]').selectOption('kpi');
     await form.locator('[name=risk]').selectOption('medium');
     await form.locator('[name=owner]').fill('Marie');
     await form.locator('[name=reviewer]').fill('  MARIE  ');
     await form.locator('[type=submit]').click();
     await expect(form.locator('[role=alert]')).toContainText('different');
     await form.locator('[name=reviewer]').fill('Jo');
     await form.locator('[name=follow_up]').fill('2027-01-15');
     await form.locator('[type=submit]').click();
     await expect(a.locator('[data-triage-open]')).toContainText('KPI reporting');
     await a.reload();await a.click('.project-nav[data-project="'+id+'"]');await a.click('[data-page=triage]');
     await a.getByLabel('Department',{exact:true}).selectOption('CorPlan');
     await expect(a.locator('[data-triage-open]')).toContainText('2027-01-15');
     ok('CorPlan intake, distinct reviewer check and follow-up preserved on local reload');
     const before=(await db(a,'workspace',{project_id:id})).triage;
     await a.selectOption('#project-view','people');
     await a.getByLabel('Member name').fill('Kris');
     await a.getByRole('button',{name:'Add member'}).click();
     await expect(a.locator('.space-members li')).toContainText('Kris');
     await a.reload();await a.click('.project-nav[data-project="'+id+'"]');
     await a.selectOption('#project-view','overview');
     await expect(a.locator('[data-space-link=people]')).toContainText('Kris');
     assert.deepEqual((await db(a,'workspace',{project_id:id})).triage,before);
     ok('Member saved after upgrade and reload without altering a triage record');
   }
   const project=await db(a,'create_project',{name:'Local only'});
   await a.reload();await a.click('[data-action=together]');await btn(a,'host-form').click();
   await a.locator('#tg-host').waitFor();
   assert.ok(await a.isDisabled('#tg-host [type=submit]'));
   const {adapters}=await cmd(a,'networks');
   assert.ok(adapters.length>0&&adapters.every(n=>n.public));
   const awaitedAddress=await a.inputValue('#tg-host [name=address]');
   const picked=adapters.find(n=>n.address===awaitedAddress);
   assert.ok(picked?.public);
   const connection=a.locator('#tg-network');
   if(process.env.PMT_EXPECT_SSID){
     assert.ok(picked.ssid===process.env.PMT_EXPECT_SSID,'Connected Wi-Fi name must match Windows');
     ok('Connected Wi-Fi name matches Windows');
   }
   const label=await connection.locator('option:checked').textContent();
   assert.ok(label===(picked.ssid||picked.label)||label.startsWith((picked.ssid||picked.label)+' · '));
   await expect(connection.locator('.tg-connected')).toHaveText('Connected');
   assert.ok(!(await connection.innerText()).includes(picked.address));
   await connection.locator('summary').click();
   assert.ok((await connection.innerText()).includes(picked.address));
   await connection.locator('summary').click();
   ok('Connected name or adapter fallback shown, local address only visible on expansion');
   const attempt={name:'Local',password:'synthetic-host-password',address:picked.address,project_id:project.id};
   await assert.rejects(cmd(a,'host',attempt),/trust this network/i);
   await assert.rejects(cmd(a,'host',{...attempt,network:picked.token}),/trust this network/i);
   await assert.rejects(cmd(a,'discover'),/trust this network/i);
   await assert.rejects(cmd(a,'discover',{network:'old-profile',trust:true}),/connection changed/i);
   await assert.rejects(cmd(a,'host',{...attempt,address:'127.0.0.1',network:picked.token,trust:true}),/selected Wi-Fi/i);
   const numericInvite=ip=>'pmt3|'+ip+':52345|'+'ab'.repeat(32)+'|'+'cd'.repeat(32);
   for(const ip of ['127.0.0.1','8.8.8.8','169.254.0.1','[::1]','example.com']){
     await assert.rejects(cmd(a,'route',{invite:numericInvite(ip)}),/Invalid or incompatible/);
   }
   if(process.env.PMT_ROUTE_FIXTURE){
     const route=await cmd(a,'route',{invite:numericInvite(process.env.PMT_ROUTE_FIXTURE)});
     assert.ok(route.routed&&route.network===picked.token);
     ok('Windows chooses physical Wi-Fi for a different private subnet without sending a join');
   }
   ok('Production routing rejects loopback, public IP, link-local, IPv6 and DNS names');
   await a.check('[name=trust]');
   await expect(a.locator('#tg-host [type=submit]')).toBeEnabled();
   await expect(a.locator('#tg-alert')).toBeEmpty();
   await a.uncheck('[name=trust]');
   await expect(a.locator('#tg-host [type=submit]')).toBeDisabled();
   assert.equal((await cmd(a,'status')).mode,'idle');
   await a.screenshot({path:path.join(run,'network-consent.png'),mask:[connection.locator('select')]});
   assert.deepEqual(errors,[]);
   ok('Native app auto-selects physical Public adapter, blocks unapproved hosting, discovery, stale selection and loopback. Checkbox enables sharing');
 }else{
 const b=await start('guest',9462);
 const shared=await db(a,'create_project',{name:'Operations'});
 const project_id=shared.id;
 const lanes=await db(a,'lanes',{project_id});
 const other=await db(a,'create_project',{name:'UNSHARED-CANARY'});
 const personal=await db(b,'create_project',{name:'Guest personal'});
 const order=await db(a,'create_task',{lane_id:lanes[0].id,title:'Order supplies',at_top:false});
 if(!process.env.PMT_BENCH){
  const mod=await db(a,'create_module',{project_id,name:'Purchasing',description:'PRIVATE-MODULE-DESCRIPTION'});
  const label=await db(a,'create_label',{project_id,name:'Supplies',color:'blue'});
  const cycle=await db(a,'create_cycle',{project_id,name:'Planning cycle',start_date:'2026-12-01',end_date:'2026-12-31'});
  await db(a,'update_task',{task:{...order,module_id:mod.id,cycle_id:cycle.id}});
  await db(a,'set_task_labels',{task_id:order.id,label_ids:[label.id]});
  const archived=await db(a,'create_task',{lane_id:lanes[0].id,title:'HOST-ARCHIVE-ONLY',at_top:false});
  await db(a,'archive_task',{id:archived.id});
 }
 if(process.env.PMT_BENCH){
  const data=JSON.parse(await db(a,'export_json'));
  const sample=data.tasks[0];
  for(let n=2;n<=499;n++)data.tasks.push({...sample,id:randomUUID(),number:n,title:'Fixture '+n,sort_order:n-1});
  await db(a,'import_json',{json:JSON.stringify(data),mode:'replace'});
  assert.equal((await db(a,'tasks',{project_id})).length,499);
 }
 await a.reload();await b.reload();
 await a.click('[data-action=together]');await btn(a,'host-form').click();
 await a.selectOption('#tg-host [name=project_id]',project_id);
 if(process.env.PMT_QA_PUBLIC){
  await expect(a.locator('#tg-host [type=submit]')).toBeDisabled();
  await a.check('#tg-host [name=trust]');
 }
 await credentials(a,'#tg-host','Ana');
 await btn(a,'copy-invite').waitFor();
 const invite=(await cmd(a,'status')).invite;
 assert.ok(!invite.includes('passphrase'));
 const [version,hostAddress,pin,proof]=invite.split('|');
 assert.ok(version==='pmt3'&&pin.length===64&&proof.length===64);
 const localInvite=['pmt2',hostAddress,pin].join('|');
 assert.equal((await cmd(a,'status')).code,pin.slice(0,16));
 await expect(a.locator('main .page-content #together')).toBeVisible();
 const otherButton=a.locator('.project-nav[data-project="'+other.id+'"]');
 await otherButton.click();
 await expect(a.locator('#together')).toBeHidden();
 await b.click('[data-action=together]');await btn(b,'join-form').click();
 if(process.env.PMT_QA_PUBLIC){
  await expect(b.locator('#tg-join [type=submit]')).toBeDisabled();
  await b.check('#tg-join [name=trust]');
  ok('Both participants confirmed the simulated Public profile for this session');
 }
 if(process.env.PMT_NEARBY){
  await btn(b,'room-0').click();
  assert.ok(await b.inputValue('#tg-join [name=invite]')===localInvite);
  assert.ok(!(await b.content()).includes(proof));
  ok('Nearby advertisement contains only the public invitation and no private proof');
  assert.ok(await b.isDisabled('#tg-join [name=password]'));
  await b.check('#tg-join [name=verified]');
  ok('Real nearby mDNS discovery with password locked until host code confirmation');
 }else{
  const selected=await cmd(b,'route',{invite});
  assert.equal(selected.routed,routedPair);
  if(routedPair){
    const [adapter]=(await cmd(b,'networks')).adapters;
    assert.equal(adapter.address,'127.0.0.129');
    assert.equal(adapter.token,selected.network);
    await assert.rejects(cmd(b,'route',{invite:localInvite}),/only on the host/);
    const attempt={name:'Guest',password:'Test-only passphrase 129!',invite,network:selected.network};
    await assert.rejects(cmd(b,'join',{...attempt,trust:true,network:'stale'}),/Connection changed/);
    if(process.env.PMT_QA_PUBLIC) await assert.rejects(cmd(b,'join',attempt),/trust this network/i);
    await assert.rejects(cmd(b,'join',{...attempt,trust:true,invite:localInvite}),/only on the host/);
    assert.equal((await cmd(a,'status')).pending,undefined);
    ok('Different simulated /25 subnets reject public invites, stale selection and unconfirmed Public access');
  }
  await b.fill('#tg-join [name=invite]',invite);
  await expect(b.locator('#tg-route')).toContainText(routedPair?'private invite':'Local connection selected');
  await expect(b.locator('#tg-join [name=invite]')).toHaveAttribute('type','password');
 }
 await credentials(b,'#tg-join','Ben');
 await expect(a.locator('[data-action=together]')).toContainText('Ben wants to join',{timeout:15000});
 await a.click('[data-action=together]');
 await btn(a,'approve').waitFor();
 assert.equal((await cmd(b,'status')).snapshot,undefined);
 assert.equal((await cmd(b,'status')).chat,undefined);
 await assert.rejects(cmd(b,'chat',{op:{kind:'chat',text:'not admitted',epoch:'forged'}}),/reconnect|connect/);
 await snap(a,'approval');await btn(a,'approve').click();
 await card(b,'Order supplies').waitFor();
 assert.ok(!JSON.stringify(await cmd(b,'status')).includes('UNSHARED-CANARY'));
 for(const p of [a,b]){
  const roster=p.locator('#tg-roster');
  await expect(roster).toContainText('Online now · 2/2');
  await expect(roster).toContainText('Ana · Host');
  await expect(roster).toContainText('Ben · Guest');
 }
 if(process.env.PMT_CHAT){
   await exerciseChat(a,b);
   await card(b,'Order supplies').click();
   await b.locator('#tg-files input[type=file]').setInputFiles({name:'packing.txt',mimeType:'text/plain',buffer:attachmentBytes});
   await b.click('#tg-files [data-attach]');
   await expect(b.locator('.tg-attachment-list')).toContainText('packing.txt');
   await snap(b,'attachment');
   await btn(b,'cancel').click();
   await card(a,'Order supplies').click();
   await expect(a.locator('.tg-attachment-list')).toContainText('packing.txt');
   await btn(a,'cancel').click();
   const feed=(await cmd(a,'status')).chat;
   assert.equal(feed.messages.length,5);
   assert.equal(feed.messages[4].taskId,(await cmd(a,'status')).snapshot.tasks[0].id);
   await assert.rejects(cmd(b,'chat',{op:{kind:'file_begin',epoch:feed.epoch,taskId:'outside',name:'bad.txt'}}),/active item/);
   await expect.poll(async()=> (await cmd(b,'status')).chat.sync,{timeout:15000}).toBe('saved');
   ok('Work item attachment synced with linked ID and blocked unrelated task');
 }
 const sharedTab=(p,key)=>p.locator('#shared-project-tabs [data-shared-page="'+key+'"]');
 if(!process.env.PMT_BENCH){
  for(const p of [a,b]){
   const header=p.locator('#app-sidebar .project-nav[data-shared-project]');
   await expect(header).toHaveAttribute('aria-expanded','true');
   await header.click();
   await expect(p.locator('#shared-project-tabs')).toBeHidden();
   await header.click();
   await expect(sharedTab(p,'work').locator('small')).toHaveText('1');
   await sharedTab(p,'overview').click();
   await expect(p.locator('#tg-board')).toContainText('Work by status');
   await p.click('[data-space-link=people]');
   if(p===a){
     await p.getByLabel('Member name').fill('Kris');
     await p.getByRole('button',{name:'Add member'}).click();
   }else{
     await expect(p.getByLabel('Member name')).toHaveCount(0);
     await assert.rejects(cmd(p,'save',{op:{kind:'person_remove',name:'Kris'}}));
   }
   await expect(p.locator('.space-members li')).toContainText('Kris');
   await p.selectOption('#project-view','overview');
   await expect(p.locator('[data-space-link=people]')).toContainText('Kris');
   await p.click('[data-space-link=triage]');
   await expect(p.locator('[data-triage-open]')).toHaveCount(1);
   for(const [key,name] of [['labels','Supplies'],['modules','Purchasing'],['cycles','Planning cycle']]){
    await sharedTab(p,key).click();
    await expect(sharedTab(p,key)).toHaveAttribute('aria-current','page');
    await expect(p.locator('#project-breadcrumb')).toHaveText(key[0].toUpperCase()+key.slice(1));
    await p.locator('#tg-board summary').filter({hasText:name}).click();
    await card(p,'Order supplies').click();
    await expect(p.locator('#tg-task [name=title]')).toHaveValue('Order supplies');
    await btn(p,'cancel').click();
   }
   await sharedTab(p,'archive').click();
   if(p===a) await expect(p.locator('#tg-board')).toContainText('HOST-ARCHIVE-ONLY');
   else{
    await expect(p.locator('#tg-board')).toContainText('Only the host');
    assert.ok(!JSON.stringify(await cmd(b,'status')).includes('HOST-ARCHIVE-ONLY'));
    assert.ok(!JSON.stringify(await cmd(b,'status')).includes('PRIVATE-MODULE-DESCRIPTION'));
   }
   await sharedTab(p,'work').click();
   await card(p,'Order supplies').waitFor();
  }
  ok('Both shared sidebars expand, select all eight sections, open associated work, and keep host archives private');
 }
 if(!process.env.PMT_BENCH){
   for(const [section,name] of [['labels','To review'],['modules','Field office']]){
     for(const p of [a,b]) await sharedTab(p,section).click();
     await b.click('[data-group-new]');
     await b.fill('#tg-group-form [name=name]',name);
     await b.click('#tg-group-form [type=submit]');
     const group=p=>p.locator('details.tg-group').filter({hasText:name});
     await group(a).locator('summary').click();
     await group(a).locator('[data-group-edit]').click();
     await a.fill('#tg-group-form [name=name]',name+' revised');
     await a.click('#tg-group-form [type=submit]');
     await expect(group(b)).toContainText(name+' revised');
     await group(b).locator('summary').click();
     await expect(group(b).locator('[data-group-delete]')).toHaveCount(0);
     await group(b).locator('[data-group-add]').click();
     if(section==='labels') await expect(b.locator('#tg-task [name=label_ids]:checked')).toHaveCount(1);
     else await expect(b.locator('#tg-task [name=module_id] option:checked')).toHaveText(name+' revised');
     await btn(b,'cancel').click();
   }
   for(const p of [a,b]) await sharedTab(p,'work').click();
   ok('Guest creates and host edits shared labels and modules, prefilled assignment and guest removal restriction');
 }
 await expect(btn(b,'delete-project')).toHaveCount(0);
 await assert.rejects(b.evaluate(projectId=>window.__TAURI_INTERNALS__.invoke('delete_project',{projectId}),project_id),/owner/);
 await assert.rejects(db(a,'delete_project',{id:project_id}),/confirm/);
 ok('Name prompts and both participants online, guest deletion and generic deletion denied');
 ok('Separate WebViews and SQLite stores, verified invitation, host consent and scope');
 await b.reload();await card(b,'Order supplies').waitFor();
 ok('Shared project recovered after guest WebView reload');
 const entry=b.locator('#app-sidebar [data-shared-project]');
 await expect(entry).toContainText('Operations');
 await expect(entry).toContainText('Shared');
 await expect(b.locator('main .page-content #together')).toBeVisible();
 await expect(b.locator('#together:modal')).toHaveCount(0);
 await b.click('.project-nav[data-project="'+personal.id+'"]');
 await expect(b.locator('#together')).toBeHidden();
 await expect(b.locator('main .page-header h1')).toHaveText('Work items');
 await db(b,'workspace_note',{project_id:personal.id,op:{kind:'note_add',body:'PERSONAL-ONLY'}});
 assert.ok(!JSON.stringify(await cmd(a,'status')).includes('PERSONAL-ONLY'));
 assert.ok(!(await db(b,'export_json')).includes('Order supplies'));
 await b.click('.nav[data-page=home]');
 await expect(b.locator('.project-grid [data-shared-project]')).toContainText('Operations');
 await snap(b,'home-with-shared');
 await b.click('.project-card[data-shared-project]');
 await card(b,'Order supplies').waitFor();
 assert.equal((await cmd(a,'status')).peerOnline,true);
 ok('Regular sidebar and Home navigation, personal notes stay private, no shared data in guest export');
 await a.reload();await card(a,'Order supplies').waitFor();
 await expect(a.locator('.project-nav[data-project="'+project_id+'"]')).toHaveCount(0);
 await expect(a.locator('.project-navigation [data-shared-project]')).toHaveCount(1);
 await otherButton.click();
 await expect(a.locator('#together')).toBeHidden();
 await a.click('main [data-ws=notes]');
 await a.fill('main textarea[name=workspace_note]','Host private note');
 await a.click('main [data-ws=save]');
 await expect(a.locator('main .ws-note')).toContainText('Host private note');
 await assert.rejects(db(a,'workspace_note',{project_id,op:{kind:'note_add',body:'bypass'}}),/Shared project/);
 await assert.rejects(db(a,'import_json',{json:'{}',mode:'replace'}),/End sharing/);
 await btn(b,'new').click();
 await b.fill('#tg-task [name=title]','Friday report');
 await b.fill('#tg-task [name=notes]','Ready for review');
 await b.click('#tg-task [type=submit]');
 await card(b,'Friday report').waitFor();
 assert.equal((await cmd(a,'status')).invite,invite);
 assert.equal((await cmd(a,'status')).peerOnline,true);
 assert.ok(!JSON.stringify(await cmd(b,'status')).includes('Host private note'));
 await a.click('.nav[data-page=home]');
 await expect(a.locator('.project-grid .project-card')).toHaveCount(2);
 await a.click('.project-grid [data-shared-project]');
 await card(a,'Friday report').waitFor();
 for(const p of [a,b]) await expect(sharedTab(p,'work').locator('small')).toHaveText(process.env.PMT_BENCH?'500':'2');
 if(!process.env.PMT_BENCH) for(const p of [a,b]){
   await sharedTab(p,'cycles').click();
   await expect(p.locator('[data-gantt]')).toHaveCount(2);
   await expect(p.locator('.gantt')).toContainText('Friday report');
   await sharedTab(p,'overview').click();
   await expect(p.locator('.db-metrics dd').first()).toHaveText('2');
   await sharedTab(p,'work').click();
 }
 await snap(a,'host-shared');
 ok('Host receives requests away from board, switches projects, edits private note and gets guest edits without ending session');
 await btn(a,'list').click();await card(a,'Friday report').click();
 await a.fill('#tg-task [name=title]','Friday report signed');
 await a.selectOption('#tg-task [name=lane_id]',lanes[1].id);
 await a.click('#tg-task [type=submit]');
 await card(b,'Friday report signed').waitFor();
 await snap(b,'shared-board');
 ok('Guest create, independent list/board views and host atomic title + lane update');
 await expect(card(b,'Friday report signed').locator('.task-author')).toHaveText('Created by Ben');
 const ws=(p,key)=>p.locator('#tg-workspace [data-ws="'+key+'"]');
 const note=p=>p.locator('#tg-workspace textarea');
 await ws(b,'activity').click();
 const events=b.locator('#tg-workspace .ws-log');
 const reportKey=shared.key+'-'+(process.env.PMT_BENCH?500:3);
 await expect(events).toContainText('Ben created '+reportKey);
 await expect(events).toContainText('Ana edited '+reportKey);
 await expect(events).toContainText('Ana moved '+reportKey+' from '+lanes[0].name+' to '+lanes[1].name);
 await snap(b,'activity');
 for(const p of [a,b])await ws(p,'notes').click();
 await note(b).fill('Meet Thursday');await ws(b,'save').click();
 for(const p of [a,b])await ws(p,'edit').click();
 await note(b).fill('Guest draft');await note(a).fill('Meet Friday');await ws(a,'save').click();
 await ws(b,'latest').waitFor();
 assert.equal(await note(b).inputValue(),'Guest draft');
 await expect(ws(b,'save')).toBeDisabled();
 await ws(b,'latest').click();
 assert.equal(await note(b).inputValue(),'Meet Friday');
 await expect(b.locator('#tg-workspace .ws-byline')).toContainText('Edited by Ana');
 await snap(b,'notes');
 for(const p of [a,b])await ws(p,'notes').click();
 ok('Persistent creator, edit and lane change log, shared notes and concurrent draft protection');
 await card(b,'Order supplies').click();await b.fill('#tg-task [name=notes]','Unsaved guest draft');
 await a.locator('.tg-typing').first().waitFor();
 await card(a,'Order supplies').click();await a.fill('#tg-task [name=notes]','Host revision');
 await a.click('#tg-task [type=submit]');
 await btn(b,'review').waitFor();
 assert.equal(await b.inputValue('#tg-task [name=notes]'),'Unsaved guest draft');
 await snap(b,'conflict');
 await btn(b,'latest').click();
 assert.equal(await b.inputValue('#tg-task [name=notes]'),'Host revision');
 await btn(b,'cancel').click();
 ok('Editing presence, conflict warning, retained draft and explicit refresh');
 if(!process.env.PMT_BENCH){
  const done=lanes.find(l=>l.status==='done');
  for(const p of [a,b]) await sharedTab(p,'triage').click();
  const intake=p=>p.locator('[data-triage-open]').filter({hasText:'Order supplies'});
  await intake(b).click();
  const triage=p=>p.locator('#triage-dialog');
  await triage(b).locator('[name=category]').selectOption('reconciliation');
  await triage(b).locator('[name=risk]').selectOption('high');
  await triage(b).locator('[name=stage]').selectOption('review');
  for(const [name,value] of Object.entries({owner:'Ben',reviewer:'Ana',action:'Check variance',follow_up:'2027-01-04',reference:'FIN-08'})){
    await triage(b).locator('[name='+name+']').fill(value);
  }
  await triage(b).locator('[type=submit]').click();
  await expect(intake(a)).toContainText('Awaiting review');
  await expect(intake(a)).toContainText('FIN-08');
  ok('Guest triage of an existing item reaches host with follow-up and review requested');
  await sharedTab(a,'overview').click();
  await sharedTab(b,'cycles').click();
  const row=b.locator('[data-gantt]').filter({hasText:'Order supplies'});
  await row.click();
  await b.selectOption('#tg-task [name=lane_id]',done.id);
  await b.click('#tg-task [type=submit]');
  await expect(row).toHaveAttribute('data-state','done');
  await expect(row).toContainText('Finished');
  await expect(a.locator('.db-ring strong')).toHaveText('50%');
  // A live peer update may replace the summary between Playwright's layout and capture.
  const captureLiveSummary=async (page,selector,name)=>{
    const section=page.locator(selector);
    const options={path:path.join(run,name)};
    try {await section.screenshot(options);}
    catch(error){
      if(!String(error).includes('not attached'))throw error;
      await section.screenshot(options);
    }
  };
  await captureLiveSummary(a,'.dashboard','dashboard.png');
  await sharedTab(a,'triage').click();
  await expect(intake(a)).toContainText('Work completed');
  await intake(a).click();
  await triage(a).locator('[name=stage]').selectOption('reviewed');
  await triage(a).locator('[name=evidence]').fill('DOC-78');
  await triage(a).locator('[type=submit]').click();
  await expect(intake(a)).toHaveCount(0);
  await a.getByLabel('Queue view').selectOption('closed');
  await intake(a).click();
  await expect(triage(a).locator('[name=evidence]')).toHaveValue('DOC-78');
  await triage(a).getByRole('button',{name:'Cancel'}).click();
  ok('Completed work remains pending until checked, then retains evidence in closed triage');
  await sharedTab(a,'overview').click();
  await captureLiveSummary(b,'.gantt','gantt.png');
  await row.click();
  await b.selectOption('#tg-task [name=lane_id]',lanes[0].id);
  await b.click('#tg-task [type=submit]');
  await expect(row).toHaveAttribute('data-state','open');
  await expect(a.locator('.db-ring strong')).toHaveText('0%');
  for(const p of [a,b]) await sharedTab(p,'work').click();
  ok('Cycles tracks completion and reopening, live Overview moves from 0 to 50 and back to 0 percent');
 }
 if(process.env.PMT_BENCH){
  const ms=[];
  for(let n=0;n<100;n++){
    const [source,target]=n%2?[b,a]:[a,b];
    const {snapshot}=await cmd(source,'status');
    assert.equal(snapshot.tasks.length,500);
    const base=snapshot.tasks.find(t=>t.title.startsWith('Order supplies'));
    const title='Order supplies — '+String(n).padStart(3,'0');
    const start=performance.now();
    await cmd(source,'save',{op:{kind:'edit',base,task:{...base,title}}});
    await target.waitForFunction(t=>[...document.querySelectorAll('#tg-board [data-card] strong')].some(x=>x.textContent===t),title,{polling:20});
    await target.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>done())));
    ms.push(Math.round(performance.now()-start));
  }
  ms.sort((a,b)=>a-b);
  console.log('500-card p95 ms',ms[94]);await writeFile(path.join(run,'latency.json'),JSON.stringify(ms));
  assert.deepEqual((await cmd(a,'status')).snapshot,(await cmd(b,'status')).snapshot);
  ok('100 alternating changes on 500 cards, both boards identical');
 }
 if(process.env.PMT_DELETE){
  await a.click('details.tg-options summary');
  const del=btn(a,'delete-project');
  await chooseDelete(a,del,'Cancel');
  await wait(500);
  assert.equal((await cmd(a,'status')).peerOnline,true);
  await card(b,'Friday report signed').waitFor();
  ok('Native Cancel preserves workspace and live connection');
  await chooseDelete(a,del,'Delete project');
  for(const p of [a,b])await p.locator('#together').waitFor({state:'detached'});
  await verifyBackup(a,project_id);
 }else{
 await b.click('.project-nav[data-project="'+personal.id+'"]');
 await expect(b.locator('#together')).toBeHidden();
 const previousChat=(await cmd(a,'status')).chat;
 if(process.env.PMT_CHAT){
   assert.equal(previousChat.saved,true);
   for(let i=0;i<100;i++) await cmd(a,'chat',{op:{kind:'chat',epoch:previousChat.epoch,text:'History item '+(i+1)}});
   await expect.poll(async()=>{
     const {chat}=await cmd(b,'status');
     return chat.sync==='saved' && chat.messages.at(-1)?.text;
   },{timeout:25000}).toBe('History item 100');
 }
 await cmd(a,'remove');
 if(process.env.PMT_CHAT){
  assert.equal((await cmd(a,'status')).chat,undefined);
  await assert.rejects(cmd(a,'chat',{op:{kind:'file_read',epoch:previousChat.epoch,id:previousChat.messages[3].id,offset:0}}),/connect/);
  ok('Removing the guest clears chat access and file reads');
 }
 await b.locator('#together').waitFor({state:'detached'});
 await expect(entry).toHaveCount(0);
 await expect(b.locator('main .page-header h1')).toHaveText('Work items');
 assert.equal((await db(b,'workspace',{project_id:personal.id})).notes[0].body,'PERSONAL-ONLY');
 assert.equal((await db(b,'projects',{include_archived:true})).length,1);
 await cmd(a,'end');
 await a.locator('#together').waitFor({state:'detached'});
 await close(clients[0]);await wait(800);
 const reopened=await start('host',9463);
 const tasks=await db(reopened,'tasks',{project_id});
 assert.ok(tasks.some(t=>t.title==='Friday report signed'&&t.lane_id===lanes[1].id));
 assert.ok(tasks.some(t=>t.notes==='Host revision'));
 const workspace=await db(reopened,'workspace',{project_id});
 assert.equal(workspace.notes[0].body,'Meet Friday');
 if(!process.env.PMT_BENCH)assert.deepEqual(workspace.people,['Kris']);
 if(!process.env.PMT_BENCH) assert.equal(workspace.triage[order.id].fields.evidence,'DOC-78');
 assert.ok(Object.values(workspace.creators).includes('Ben'));
 ok('Revocation, guest personal workspace unchanged and host restart persistence');
 await reopened.click('.project-nav[data-project="'+project_id+'"]');
 if(process.env.PMT_CHAT){
   await verifySavedChat(reopened,project_id,previousChat);
   await reopened.click('.project-nav[data-project="'+project_id+'"]');
 }
 await reopened.click('[data-page=overview]');
 await reopened.click('[data-action=project-settings]');
 const del=reopened.locator('[data-delete-project="'+project_id+'"]');
 await chooseDelete(reopened,del,'Cancel');
 await expect(del).toBeVisible();
 await chooseDelete(reopened,del,'Delete project');
 await reopened.locator('.project-nav[data-project="'+project_id+'"]').waitFor({state:'detached'});
 await verifyBackup(reopened,project_id);
 }
 assert.deepEqual(errors,[]);
 }
} catch(e){
 for(const c of clients)if(!publicCheck&&c.page&&!c.page.isClosed()){
   console.log(c.tag,c.page.url(),await c.page.locator('body').innerText({timeout:2000}).then(t=>t.slice(-470)).catch(()=>''));await snap(c.page,c.tag+'-failure').catch(()=>{});
 }
 console.log(errors);throw e;
}finally{
 await Promise.all(clients.map(close));await writeFile(path.join(run,'result.json'),JSON.stringify({steps,errors}));
}
