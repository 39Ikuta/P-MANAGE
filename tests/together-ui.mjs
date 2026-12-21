// Standalone: node tests/together-ui.mjs. Real frontend, synthetic Tauri transport only.
import { chromium, expect } from '@playwright/test';
import { createServer } from 'vite';
import { mkdir } from 'node:fs/promises';

const output='artifacts/together-ui';
await mkdir(output,{recursive:true});
const server=await createServer({configFile:false,cacheDir:output+'/vite',optimizeDeps:{entries:['index.html']},server:{watch:null,host:'127.0.0.1',port:0}});
let browser;
try{
  await server.listen();
  browser=await chromium.launch({channel:'msedge',headless:true});
  const page=await browser.newPage({viewport:{width:1000,height:640}});
  page.setDefaultTimeout(15000);
  const errors=[];
  page.on('pageerror',err=>{errors.push(String(err));console.log(String(err));});
  await page.addInitScript(()=>{
    const project={id:'a',key:'OPS',name:'Office logistics',theme_colors:[]};
    const room={alias:'Cedar 42',invite:'trusted-test-invite',code:'0123456789abcdef'};
    const snapshot={project,notes:[],events:[],creators:{alpha:'Ana'},labels:[{id:'hot',name:'Orders',color:'#365eb0'}],
      modules:[{id:'purchasing',name:'Purchasing'}],
      cycles:[{id:'dec',name:'December handover',start_date:'2026-12-01',end_date:'2026-12-31'}],
      lanes:[{id:'todo',name:'To do'},{id:'doing',name:'In progress'},{id:'done',name:'Done'}],
      tasks:[{id:'alpha',project_id:'a',number:12,title:'Order supplies',notes:'Blue folders',
        priority:'high',kind:'task',label_ids:['hot'],lane_id:'todo'}]};
    const privateProject={...project,id:'secret',key:'PERSONAL',name:'PRIVATE_CANARY'};
    const privateTask={...snapshot.tasks[0],id:'secret-task',project_id:privateProject.id,title:'Personal reminder',label_ids:[]};
    const params=new URLSearchParams(location.search);
    const adapter={address:'192.168.12.3',token:'abc',label:'Wi-Fi',public:params.has('public'),ssid:'Cedar Office'};
    if(params.has('dark')||params.has('project-only')){
      localStorage.setItem('p-manage-settings',JSON.stringify({theme:params.has('dark')?'dark':'light'}));
    }
    const q=window.qa={snapshot,state:{mode:'idle'},ops:[],localDuringSession:0,personalReads:[],actions:[],adapterUse:[],adapter,ssidLeaks:[]};
    if(params.has('resume')) q.state={mode:'guest',snapshot,name:'Ana',peer:'Ben',peerOnline:true,seq:3};
    window.isTauri=true;
    window.__TAURI_INTERNALS__={metadata:{currentWindow:{label:'main'}},transformCallback:()=>1,unregisterCallback:()=>{},
      async invoke(command,args){
        if(q.adapter.ssid&&JSON.stringify(args??{}).includes(q.adapter.ssid)){
          q.ssidLeaks.push(command);
        }
        if(command==='store_call'){
          if(q.state.mode!=='idle'){
            if(['hosting','guest'].includes(q.state.mode)&&['projects','tasks','creators','workspace','lanes','labels','modules','cycles','pins','data_version'].includes(args.method)){
              q.personalReads.push({method:args.method,id:args.args.project_id,mode:q.state.mode});
            }
            else q.localDuringSession++;
          }
          if(args.method==='workspace')return {notes:[],events:[],creators:{}};
          if(args.method==='creators')return {};
          if(args.method==='projects') return params.has('project-only')?[]:[project,privateProject];
          if(args.method==='tasks') return args.args.project_id==='a'?snapshot.tasks:[privateTask];
          if(args.method==='lanes') return snapshot.lanes;
          if(args.method==='data_version') return 1;
          return [];
        }
        if(command==='ai_status')return [];
        if(command==='plugin:dialog|message')return 'Ok';
        if(command!=='together') return 1;
        const req=args.request;
        if(req.action!=='status')q.actions.push(req.action);
        if(['host','discover','join'].includes(req.action)){
          q.adapterUse.push({action:req.action,network:req.network,trust:req.trust===true});
        }
        switch(req.action){
          case 'networks':{
            const adapters=[structuredClone(q.adapter)];
            if(params.has('route')) adapters.push({address:'10.5.0.10',token:'ethernet',label:'Ethernet',public:true});
            return {mode:'idle',networks:adapters.map(a=>a.address),adapters};
          }
          case 'route':{
            if(Object.keys(req).sort().join(',')!=='action,invite') throw new Error('Unexpected data in local lookup.');
            if(req.invite.includes('10.0.1.2:')) return new Promise(resolve=>{
              q.release=()=>resolve({network:'ethernet',routed:true});
            });
            if(req.invite.includes('10.0.1.3:')) throw new Error('No eligible connection.');
            if(req.invite.includes('10.0.1.4:')) return new Promise(resolve=>{
              q.switchAdapter=()=>resolve({network:'ethernet',routed:true});
            });
            return {network:'abc',routed:false};
          }
          case 'discover':return {mode:'idle',rooms:[room]};
          case 'host':q.state={mode:'hosting',name:req.name,...room,snapshot,seq:1,
            archived:[{...snapshot.tasks[0],id:'archived',number:8,title:'Archived order',archived_at:1}]};break;
          case 'join':q.state={mode:'joining',name:req.name};break;
          case 'approve':q.state.peer=req.pending;q.state.peerOnline=true;delete q.state.pending;break;
          case 'remove':delete q.state.peer;q.state.closed=true;break;
          case 'save':{
            const op=req.op;
            q.ops.push(op);
            if(op.kind==='person_add')snapshot.people=[...(snapshot.people??[]),op.name];
            if(op.kind==='triage'){
              if(!snapshot.tasks.some(t=>t.id===op.id)||(snapshot.triage?.[op.id]?.revision??0)!==op.revision)
                throw new Error('Review the updated record.');
              snapshot.triage??={};
              snapshot.triage[op.id]={fields:op.fields,revision:op.revision+1};
            }
            if(op.kind==='create')snapshot.tasks.push({...op.task,id:'b',number:13});
            if(op.kind==='edit') Object.assign(snapshot.tasks[0],op.task);
            if(op.kind==='move') snapshot.tasks[0].lane_id=op.lane_id;
            q.state.seq++;
            break;
          }
          case 'end':q.state={mode:'idle'};break;
        }
        const copy=structuredClone(q.state);
        if(req.action==='status'&&copy.seq===req.seq)delete copy.snapshot;
        return copy;
      }};
    window.__TAURI_EVENT_PLUGIN_INTERNALS__={unregisterListener:()=>{}};
  });
  await page.goto(server.resolvedUrls.local[0]);
  const el=selector=>page.locator(selector);
  const button=name=>el('[data-do="'+name+'"]');
  const field=name=>el('#together [name="'+name+'"]');
  const expectConnection=async(name,category)=>{
    const network=el('#tg-network');
    const details=network.locator('details');
    const toggle=details.locator('summary');
    await expect(field('address')).toBeVisible();
    await expect(field('address').locator('option:checked')).toContainText(name);
    await expect(field('address')).not.toContainText('192.168.12.3');
    await expect(network.locator('.tg-connected')).toHaveText('Connected');
    await expect(toggle).toHaveText('Connection details');
    expect(await details.evaluate(node=>node.open)).toBe(false);
    expect(await network.innerText()).not.toContain('192.168.12.3');
    await toggle.click();
    await expect(details).toContainText('192.168.12.3');
    await expect(details).toContainText(category);
    await toggle.click();
    if(category==='Public'){
      await expect(field('trust')).toBeVisible();
      await expect(el('#tg-trust')).toContainText('Public');
    }
  };
  const expectLocalOnly=async()=>{
    const result=await page.evaluate(()=>({
      leaks:window.qa.ssidLeaks,
      stored:JSON.stringify([localStorage,sessionStorage]).includes(window.qa.adapter.ssid)
    }));
    expect(result).toEqual({leaks:[],stored:false});
  };
  const credentials=async()=>{await field('name').fill('Ana');await field('password').fill('a test passphrase');};
  const start=()=>el('[data-action=together]').click();
  const expectAdapter=async trust=>{
    const requests=await page.evaluate(()=>window.qa.adapterUse);
    // Background discovery may repeat while the user is deciding which room to open.
    expect(requests.map(r=>r.action).join(',')).toMatch(/^host,(discover,)+join$/);
    for(const request of requests)expect(request).toMatchObject({network:'abc',trust});
  };
  const submit=()=>el('#together [type=submit]').click();
  await start();
  await button('host-form').click();
  await expectConnection('Cedar Office','Private');
  await field('project_id').selectOption('a');
  await expect(el('#tg-preview')).toContainText('1 active');
  await button('generate').click();
  expect((await field('password').inputValue()).length).toBe(20);
  await expect(field('name')).toHaveValue('');
  await field('name').fill('   ');await submit();
  await expect(el('#tg-alert')).toContainText('Enter your name');
  await credentials();await submit();
  await expect(el('#tg-roster')).toContainText('1/2');
  await expect(el('#together')).not.toContainText('PRIVATE_CANARY');
  const sharedNav=el('.project-navigation [data-shared-project]');
  const sharedHome=el('.project-grid [data-shared-project]');
  const tabs=el('#app-sidebar .project-nav[data-shared-project] + .project-tabs');
  const tab=name=>tabs.locator('button.nav[data-shared-page="'+name+'"]');
  const sharedTitle=el('#together .page-header h1');
  const assertTabs=async count=>{
    await expect(sharedNav).toHaveAttribute('aria-expanded','true');
    await expect(sharedNav.locator('svg[data-lucide^="chevron"]')).toBeVisible();
    await expect(tabs.locator('button.nav[data-shared-page]')).toHaveCount(8);
    await expect(tabs.locator('button.nav[data-shared-page] span')).toHaveText(
      ['Overview','Work items','Triage','People','Modules','Labels','Cycles','Archive']);
    await expect(tab('work').locator('small')).toHaveText(String(count));
    await expect(tab('work')).toHaveClass(/\bactive\b/);
    await expect(sharedTitle).toHaveText('Work items');
  };
  async function exerciseTabs(isHost,count){
    await assertTabs(count);
    await sharedNav.press('Enter');
    await expect(sharedNav).toHaveAttribute('aria-expanded','false');
    await expect(tabs).toBeHidden();
    await expect(el('#together')).toBeVisible();
    await sharedNav.press('Space');
    await assertTabs(count);
    const draft=el('#tg-workspace textarea');
    await button('list').click();
    await el('#tg-workspace [data-ws=notes]').click();
    await draft.fill('Keep this note while browsing tabs');
    const begin=await page.evaluate(()=>window.qa.personalReads.length);
    const labels={overview:'Work by status',people:'Project members',triage:'Order supplies',modules:'Purchasing',labels:'Orders',cycles:'December handover',
      archive:isHost?'Archived order':'Only the host can view and restore archived work items.'};
    for(const [key,text] of Object.entries(labels)){
      await tab(key).click();
      await expect(tab(key)).toHaveClass(/\bactive\b/);
      await expect(tabs.locator('.nav.active')).toHaveCount(1);
      await expect(sharedTitle).toHaveText(key==='overview'?/^(Overview|Office logistics)$/:key[0].toUpperCase()+key.slice(1));
      await expect(el('#tg-board')).toContainText(text);
      if(key==='overview'){
        await expect(el('.dashboard .db-metrics dd').first()).toHaveText(String(count));
        await expect(el('.db-outlook')).toBeVisible();
        await el('.dashboard').screenshot({path:output+'/dashboard-'+isHost+'.png'});
      }
      if(key==='people'){
        if(isHost){
          await page.getByLabel('Member name').fill('Rae');
          await page.getByRole('button',{name:'Add member'}).click();
        }else{
          await expect(page.getByLabel('Member name')).toHaveCount(0);
          await expect(el('[data-person]')).toHaveCount(0);
        }
        await expect(el('.space-members')).toContainText('Rae');
        await expect(tab('people').locator('small')).toHaveText('1');
        await page.getByLabel('Project view',{exact:true}).selectOption('overview');
        await expect(el('[data-space-link=people]')).toContainText('Rae');
        await el('[data-space-link=triage]').click();
        await expect(tab('triage')).toHaveAttribute('aria-current','page');
        await expect(tab('triage').locator('small')).toHaveText(String(count));
        await expect(page.getByLabel('Project view',{exact:true})).toHaveValue('triage');
      }
      if(key==='triage'){
        const row=el('[data-triage-open=alpha]');
        const dialog=el('#triage-dialog');
        const input=name=>dialog.locator('[name='+name+']');
        const save=dialog.getByRole('button',{name:'Save triage'});
        await expect(el('[data-triage-open]')).toHaveCount(count);
        await expect(el('#tg-board')).not.toContainText('Archived order');
        await row.click();
        if(isHost){
          await input('category').selectOption('finding');
          await input('risk').selectOption('high');
          await input('owner').fill('Ana');
          await input('reviewer').fill('Ben');
          await input('stage').selectOption('review');
          await input('reference').fill('AUD-84');
          await input('action').fill('Check corrective action');
          await input('follow_up').fill('2027-02-15');
        }else{
          await expect(input('category')).toHaveValue('finding');
          await expect(input('reference')).toHaveValue('AUD-84');
          await expect(input('follow_up')).toHaveValue('2027-02-15');
          await input('stage').selectOption('reviewed');
          await save.click();
          await expect(dialog.getByRole('alert')).toContainText(/evidence/i);
          await input('evidence').fill('DOC-333');
        }
        await save.click();
        await expect(dialog).toBeHidden();
        await expect(row).toContainText(isHost?'Awaiting review':'Reviewed');
        await page.screenshot({path:output+'/triage-'+(isHost?'host':'guest')+'.png'});
        await el('[data-triage-task=alpha]').click();
        await expect(el('#tg-task [name=title]')).toHaveValue('Order supplies');
        await button('cancel').click();
      }
      if(key==='cycles'){
        await expect(el('[data-gantt]')).toHaveCount(count);
        await el('.gantt').screenshot({path:output+'/cycles-'+isHost+'.png'});
        await el('[data-gantt]').first().click();
        await expect(el('#tg-task')).toBeVisible();
        await button('cancel').click();
      }
      if(key==='modules'||key==='labels'){
        await expect(el('[data-group-new]')).toBeVisible();
        await expect(el('[data-group-delete]')).toHaveCount(isHost?1:0);
      }
      await expect(el('#together')).not.toContainText('PRIVATE_CANARY');
      if(key==='archive'){
        if(isHost)await expect(el('[data-restore=archived]')).toBeVisible();
        else{
          await expect(el('#together [data-restore]')).toHaveCount(0);
          await expect(el('#together')).not.toContainText('Archived order');
        }
      }
    }
    await tab('work').click();
    await assertTabs(count);
    await expect(button('list')).toHaveAttribute('aria-pressed','true');
    await expect(draft).toHaveValue('Keep this note while browsing tabs');
    await draft.fill('');
    await el('#tg-workspace [data-ws=notes]').click();
    await button('board').click();
    await tab('labels').click();
    await tab('work').click();
    await expect(button('board')).toHaveAttribute('aria-pressed','true');
    await expect(el('#tg-board [data-card]')).toHaveCount(count);
    const reads=await page.evaluate(n=>window.qa.personalReads.slice(n),begin);
    expect(reads.filter(r=>['workspace','modules','cycles','labels'].includes(r.method))).toEqual([]);
    console.log('PASS',isHost?'Host':'Guest','eight shared tabs with triage, disclosure, count, navigation, archive boundary, view and draft retention');
  }
  await expect(el('main .page-content #together')).toBeVisible();
  await expect(el('#together:modal')).toHaveCount(0);
  await expect(sharedNav).toContainText('Office logistics');
  await expect(el('.project-navigation [data-project=a]')).toHaveCount(0);
  await expect(el('.project-navigation .project-nav')).toHaveCount(2);
  await expect(button('copy-invite')).toBeVisible();
  await exerciseTabs(true,1);
  await el('.project-nav[data-project=secret]').click();
  await expect(el('#together')).toBeHidden();
  await expect(el('main .page-header h1')).toHaveText('Work items');
  await expect(el('main [data-task=secret-task]')).toContainText('Personal reminder');
  await expect(sharedNav).toBeVisible();
  await page.evaluate(()=>window.qa.state.pending='Ben <img src=x>');
  const admission=el('[data-action=together]');
  await expect(admission).toContainText('wants to join');
  await expect(admission.locator('img')).toHaveCount(0);
  await expect(el('#together')).toBeHidden();
  await page.screenshot({path:output+'/off-board.png'});
  await el('.nav[data-page=home]').click();
  await expect(sharedHome).toContainText('Office logistics');
  await expect(el('.project-grid [data-project=a]')).toHaveCount(0);
  await expect(el('.project-grid [data-project=secret]')).toHaveCount(1);
  await expect(sharedNav).toHaveCount(1);
  await expect(admission).toContainText('wants to join');
  const hostReads=await page.evaluate(()=>window.qa.personalReads.filter(r=>r.mode==='hosting'));
  expect(hostReads).toContainEqual({mode:'hosting',method:'workspace',id:'secret'});
  expect(hostReads.filter(r=>r.method==='workspace'&&r.id==='a')).toHaveLength(0);
  await sharedNav.click();
  await expect(el('main .page-content #together')).toBeVisible();
  await expect(el('#together')).not.toContainText('Personal reminder');
  await expect(button('decline')).toBeVisible();
  expect(await page.evaluate(()=>window.qa.actions.filter(v=>v==='host'||v==='end'))).toEqual(['host']);
  console.log('PASS Host can browse personal work and Home without duplicate project entries or losing admission controls');
  await expect(el('#tg-session-panel')).toContainText('Ben <img src=x>');
  await expect(el('#tg-session-panel img')).toHaveCount(0);
  await button('approve').click();
  await expect(el('#tg-roster')).toContainText('2/2');
  await expect(el('#tg-roster [data-online=true]')).toHaveCount(2);
  await expect(admission).toHaveCount(0);
  await page.screenshot({path:output+'/host.png'});
  await el('.nav[data-page=home]').click();
  await expect(admission).not.toContainText('wants to join');
  await sharedHome.click();
  await expect(button('remove')).toBeVisible();
  await expect(el('#tg-roster')).toContainText('2/2');
  expect(await page.evaluate(()=>window.qa.actions.filter(v=>v==='host'||v==='end'))).toEqual(['host']);
  await page.evaluate(()=>window.qa.state.peerOnline=false);
  await expect(el('#tg-roster')).toContainText('Online now · 1/2');
  await expect(el('#tg-roster [data-online=false]')).toContainText('Reconnecting');
  await page.evaluate(()=>window.qa.state.peerOnline=true);
  await expect(el('#tg-roster')).toContainText('Online now · 2/2');
  console.log('PASS Host preview, credentials, scoped board, escaped guest, approval');
  await button('new').click();
  await field('title').fill('Review orders');
  await field('lane_id').selectOption('doing');await submit();
  await expect(el('[data-column=doing]')).toContainText('Review orders');
  await expect(tab('work').locator('small')).toHaveText('2');
  await el('#tg-board').evaluate(node=>node.scrollIntoView({block:'start'}));
  await el('[data-card=alpha]').dragTo(el('[data-column=done] .lane-heading'));
  await expect(el('[data-column=done]')).toContainText('Order supplies');
  expect(await page.evaluate(()=>window.qa.ops.find(op=>op.kind==='move').orders)).toEqual({todo:['alpha'],done:[]});
  await button('list').click();
  await el('[data-card=alpha]').click();
  await field('notes').fill('My unsaved draft');
  await page.evaluate(()=>{window.qa.snapshot.tasks[0].notes='Concurrent update';window.qa.state.seq++;});
  await expect(el('#tg-conflict')).toContainText('Concurrent update');
  await expect(field('notes')).toHaveValue('My unsaved draft');
  await expect(el('#tg-task [type=submit]')).toBeDisabled();
  await page.screenshot({path:output+'/conflict.png'});
  await button('review').click();await submit();
  expect(await page.evaluate(()=>window.qa.ops.at(-1).base.notes)).toBe('Concurrent update');
  await button('remove').click();await expect(el('#tg-roster')).toContainText('Closed');
  await button('end').click();
  console.log('PASS Create, drag, task compare, deliberate save against latest, removal, exit');
  await start();await button('join-form').click();
  await expectConnection('Cedar Office','Private');
  await button('room-0').click();
  await expect(field('password')).toBeDisabled();
  await field('verified').check();
  await credentials();await submit();
  await expect(el('#together')).toContainText('Waiting for host');
  await expect(el('#together')).not.toContainText('Office logistics');
  await page.evaluate(()=>Object.assign(window.qa.state,{mode:'guest',snapshot:window.qa.snapshot,seq:10,peer:'Ben',peerOnline:true,editing:'alpha'}));
  await expect(el('#tg-roster')).toContainText('2/2');
  await expect(el('[data-card=alpha]')).toContainText('Ben is editing');
  await expect(button('archive')).toHaveCount(0);
  await expect(el('.project-navigation [data-shared-project]')).toContainText('Shared');
  await expect(el('main .page-content #together')).toBeVisible();
  await expect(el('#together:modal')).toHaveCount(0);
  await page.screenshot({path:output+'/guest.png'});
  await exerciseTabs(false,2);
  await el('[data-action=collapse-sidebar]').click();
  await expect(el('#app-sidebar')).toBeHidden();
  await el('[data-action=expand-sidebar]').click();
  await el('#tg-workspace [data-ws=notes]').click();
  await el('#tg-workspace textarea').fill('Private unsaved draft');
  await el('.project-nav[data-project=secret]').click();
  await expect(el('#together')).toBeHidden();
  await expect(el('main .page-header h1')).toHaveText('Work items');
  await expect(el('[data-shared-project]')).toBeVisible();
  await el('.nav[data-page=home]').click();
  await expect(el('.project-grid [data-shared-project]')).toContainText('Office logistics');
  await el('.project-grid [data-shared-project]').click();
  await expect(el('#tg-workspace textarea')).toHaveValue('Private unsaved draft');
  await el('#tg-workspace textarea').fill('');
  await el('#tg-workspace [data-ws=notes]').click();
  console.log('PASS Joined project in regular sidebar, personal navigation, collapse and unsent draft isolation');
  await page.keyboard.press('Control+k');
  await expect(el('#tg-search')).toBeFocused();
  await el('#tg-search').fill('PRIVATE_CANARY');
  await expect(el('[data-card]')).toHaveCount(0);
  await el('#tg-search').fill('');
  await el('[data-card=alpha]').click();
  await field('title').fill('Guest draft');
  await page.evaluate(()=>window.qa.state.mode='reconnecting');
  await expect(el('#tg-task [type=submit]')).toBeDisabled();
  await page.evaluate(()=>window.qa.state.mode='guest');
  await expect(el('#tg-task [type=submit]')).toBeEnabled();
  await expect(field('title')).toHaveValue('Guest draft');
  await submit();
  await tab('triage').click();
  await el('[data-triage-open=alpha]').click();
  await expect(el('#triage-dialog [name=evidence]')).toHaveValue('DOC-333');
  await page.evaluate(()=>window.qa.state={mode:'idle',notice:'Access revoked'});
  await expect(el('#triage-dialog')).toHaveCount(0);
  await expect(el('#together')).toHaveCount(0);
  await expect(el('#toast')).toHaveText('Access revoked');
  await expect(el('[data-shared-project]')).toHaveCount(0);
  expect(await page.evaluate(()=>window.qa.localDuringSession)).toBe(0);
  expect(await page.evaluate(()=>JSON.stringify(localStorage))).not.toContain('Guest draft');
  await expectAdapter(false);
  await expectLocalOnly();
  console.log('PASS Verification, pending guest privacy, presence, guest scope, reconnect draft, revocation closes shared triage');
  await page.goto(server.resolvedUrls.local[0]+'?resume');
  await expect(el('#tg-roster')).toContainText('2/2');
  await expect(el('[data-card=alpha]')).toHaveText(/Order supplies/);
  expect(await page.evaluate(()=>window.qa.localDuringSession)).toBe(0);
  await expect(el('.project-nav[data-project=secret]')).toBeVisible();
  await button('end').click();
  await expect(el('[data-action=together]')).toBeVisible();
  console.log('PASS Native session rehydration before personal data, exit to personal workspace');
  // A Public connection never implies user consent, even with only one eligible adapter.
  await page.goto(server.resolvedUrls.local[0]+'?public');
  await start();await button('host-form').click();
  await expectConnection('Cedar Office','Public');
  await field('project_id').selectOption('a');
  await expect(field('address')).toBeVisible();
  await expect(field('trust')).not.toBeChecked();
  await credentials();
  await el('#tg-host').evaluate(form=>form.requestSubmit());
  expect(await page.evaluate(()=>window.qa.adapterUse)).toEqual([]);
  await field('trust').check();
  await submit();
  await expect(el('#tg-roster')).toContainText('1/2');
  expect(await page.evaluate(()=>window.qa.adapterUse)).toEqual([{action:'host',network:'abc',trust:true}]);
  await button('end').click();
  await expect(el('#together')).toHaveCount(0);
  await start();await button('join-form').click();
  await expect(field('address')).toBeVisible();
  await expect(field('trust')).not.toBeChecked();
  await expect(button('room-0')).toHaveCount(0);
  await expectConnection('Cedar Office','Public');
  await field('invite').fill('trusted-test-invite');
  await credentials();
  await el('#tg-join').evaluate(form=>form.requestSubmit());
  expect(await page.evaluate(()=>window.qa.adapterUse.map(r=>r.action))).toEqual(['host']);
  await page.screenshot({path:output+'/public-consent.png'});
  await field('trust').check();
  await expect(button('room-0')).toBeVisible();
  await button('room-0').click();
  await field('verified').check();
  await credentials();
  await submit();
  await expect(el('#together')).toContainText('Waiting for host');
  await expectAdapter(true);
  await button('end').click();
  console.log('PASS Public trust required separately for hosting and joining, no discovery or direct join without consent');
  await start();await button('join-form').click();
  await field('trust').check();
  await expect(button('room-0')).toBeVisible();
  await field('invite').fill('old-wifi-pasted-invite');
  await credentials();
  await page.evaluate(()=>window.qa.adapter={...window.qa.adapter,token:'new-network'});
  await expect(field('trust')).not.toBeChecked({timeout:12000});
  await expect(field('invite')).toHaveValue('');
  await expect(field('password')).toHaveValue('');
  await expect(el('#tg-join [type=submit]')).toBeDisabled();
  await expectConnection('Cedar Office','Public');
  await expect(field('trust')).not.toBeChecked();
  await expect(button('room-0')).toHaveCount(0);
  expect(await page.evaluate(()=>window.qa.adapterUse.filter(r=>r.network==='new-network'))).toHaveLength(0);
  await field('trust').check();
  await expect(button('room-0')).toBeVisible();
  expect(await page.evaluate(()=>window.qa.adapterUse.at(-1))).toEqual({action:'discover',network:'new-network',trust:true});
  await expectLocalOnly();
  console.log('PASS Public network replacement with identical IP and SSID clears credentials and requires fresh consent');
  await page.setViewportSize({width:1280,height:1000});
  for(const theme of ['light','dark']){
    await page.goto(server.resolvedUrls.local[0]+'?public'+(theme==='dark'?'&dark':''));
    await start();await button('join-form').click();
    await expect(el('html')).toHaveAttribute('data-theme',theme);
    await expectConnection('Cedar Office','Public');
    await expect(field('trust')).not.toBeChecked();
    await page.screenshot({path:output+'/public-wifi-'+theme+'.png'});
    await page.setViewportSize({width:1000,height:640});
    await page.screenshot({path:output+'/public-wifi-'+theme+'-small.png'});
    expect(await el('#together').evaluate(node=>node.scrollWidth<=node.clientWidth)).toBe(true);
    await el('#tg-join [type=submit]').scrollIntoViewIfNeeded();
    await expect(el('#tg-join [type=submit]')).toBeInViewport();
    await page.setViewportSize({width:1280,height:1000});
    await expectLocalOnly();
  }
  console.log('PASS Wi-Fi name, collapsed connection details, local-only metadata, light and dark prompts');
  const unusual='</option><img src=x> & QA';
  await page.evaluate(ssid=>window.qa.adapter.ssid=ssid,unusual);
  await button('home').click();
  await button('host-form').click();
  await expectConnection(unusual,'Public');
  await expect(el('#tg-network img')).toHaveCount(0);
  await expectLocalOnly();
  for(const label of ['Wi-Fi','Ethernet']){
    await button('home').click();
    await page.evaluate(label=>window.qa.adapter={...window.qa.adapter,label,ssid:null},label);
    await button('join-form').click();
    await expectConnection(label,'Public');
    await expect(field('address')).not.toContainText('null');
    await expect(field('address')).not.toContainText('Cedar Office');
  }
  console.log('PASS Escaped markup in a network name, Wi-Fi and Ethernet fallback without an SSID');
  await page.goto(server.resolvedUrls.local[0]+'?route');
  await start();await button('join-form').click();
  await expect(button('room-0')).toBeVisible();
  const inviteFor=address=>'pmt3|'+address+':6543|'+'a'.repeat(64)+'|'+'c'.repeat(64);
  const pasted=field('invite');
  await expect(pasted).toHaveAttribute('type','password');
  await pasted.fill(inviteFor('10.0.1.2'));
  await page.waitForFunction(()=>!!window.qa.release);
  await pasted.fill(inviteFor('192.168.12.50'));
  await credentials();
  await expect(el('#tg-route')).toContainText('Local connection selected');
  await page.evaluate(()=>window.qa.release());
  await expect(field('address')).toHaveValue('192.168.12.3');
  await expect(field('password')).toHaveValue('a test passphrase');
  await expect(el('#tg-join [type=submit]')).toBeEnabled();
  await pasted.fill(inviteFor('10.0.1.3'));
  await expect(field('password')).toHaveValue('');
  await expect(el('#tg-route')).toContainText('No eligible connection.');
  await expect(el('#tg-join [type=submit]')).toBeDisabled();
  await pasted.fill(inviteFor('10.0.1.4'));
  await field('password').fill('old-network-password');
  await page.waitForFunction(()=>!!window.qa.switchAdapter);
  await page.evaluate(()=>window.qa.switchAdapter());
  await expect(field('address')).toHaveValue('10.5.0.10');
  await expect(field('trust')).not.toBeChecked();
  await expect(field('password')).toHaveValue('');
  await expect(pasted).toHaveValue(inviteFor('10.0.1.4'));
  await expect(el('#tg-join [type=submit]')).toBeDisabled();
  await expect(el('#tg-join')).not.toContainText(inviteFor('10.0.1.4'));
  await page.screenshot({path:output+'/routed-public.png'});
  await field('trust').check();
  await credentials();
  await submit();
  await expect(el('#together')).toContainText('Waiting for host');
  expect(await page.evaluate(()=>window.qa.adapterUse.filter(r=>r.network==='ethernet'))).toEqual([
    {action:'join',network:'ethernet',trust:true}
  ]);
  expect(await page.evaluate(()=>JSON.stringify([localStorage,sessionStorage]))).not.toContain('pmt3|');
  console.log('PASS Routed invite switch, stale lookups, unchanged adapter, password reset, Public trust and no extra discovery');
  await page.setViewportSize({width:1280,height:900});
  for(const theme of ['light','dark']){
    await page.goto(server.resolvedUrls.local[0]+'?resume&project-only'+(theme==='dark'?'&dark':''));
    await expect(el('html')).toHaveAttribute('data-theme',theme);
    await expect(el('.project-navigation .project-nav')).toHaveCount(1);
    await assertTabs(1);
    await expect(tab('archive')).toBeInViewport({ratio:1});
    await page.screenshot({path:output+'/shared-tabs-'+theme+'.png'});
    if(theme==='dark'){
      const header=await sharedNav.boundingBox();
      const list=await tabs.boundingBox();
      const sidebar=await el('#app-sidebar').boundingBox();
      await page.screenshot({path:output+'/shared-project-dark.png',clip:{
        x:sidebar.x,y:Math.floor(header.y)-8,width:sidebar.width,
        height:Math.ceil(list.y+list.height)-Math.floor(header.y)+16
      }});
    }
  }
  console.log('PASS Single shared project and all eight tabs visible in light and dark themes');
  await button('end').click();
  await expect(el('#together')).toHaveCount(0);
  await el('.nav[data-page=settings]').click();
  await expect(el('.about strong')).toHaveText('Developed by: PNSLAI Dev Team');
  await expect(el('.about')).toContainText('© 2026 PNSLAI Dev Team');
  await expect(el('main')).not.toContainText(/openboard|igorsyrbu/i);
  await el('.about').screenshot({path:output+'/about-dark.png'});
  console.log('PASS Settings About shows only PNSLAI Dev Team developer credit');
  expect(errors).toEqual([]);
}finally{await browser?.close();await server.close();}
