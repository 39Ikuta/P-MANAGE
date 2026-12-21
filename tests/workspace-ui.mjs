// Standalone UI exercise with a synthetic Tauri bridge. Run node tests/workspace-ui.mjs.
import {chromium, expect} from '@playwright/test';
import {createServer} from 'vite';
import {mkdir} from 'node:fs/promises';

const output='artifacts/workspace-ui';
await mkdir(output,{recursive:true});
const server=await createServer({configFile:false,cacheDir:output+'/vite',optimizeDeps:{entries:['index.html']},server:{watch:null,host:'127.0.0.1',port:0}});
let browser;
try{
  await server.listen();
  browser=await chromium.launch({channel:'msedge',headless:true});
  const page=await browser.newPage({viewport:{width:1000,height:640}});
  const errors=[];
  page.on('pageerror',err=>{errors.push(String(err));console.error(err);});
  page.setDefaultTimeout(15000);
  await page.addInitScript(()=>{
    const projects=['Office logistics','Reception','Old project'].map((name,i)=>({
      id:'p'+i,key:'P'+i,name,theme_colors:[],theme_mode:'auto',archived:i===2,
    }));
    const task={id:'a',number:1,project_id:'p0',title:'Order folders',notes:'',label_ids:[],
      lane_id:'todo',priority:'low',kind:'task',status:'todo'};
    const boards=Object.fromEntries(projects.map(p=>[p.id,{notes:[],events:[],creators:{a:'Ana'}}]));
    const q=window.qa={projects,boards,confirm:true,calls:[],counter:0};
    window.isTauri=true;
    window.__TAURI_INTERNALS__={
      async invoke(command,args){
        if(command==='together') return args.request.action==='offline_list'?[]:{mode:'idle'};
        if(command==='ai_status') return [];
        if(command==='plugin:dialog|message') return q.confirm?'Ok':'Cancel';
        if(command==='delete_project'){
          q.calls.push({command,id:args.projectId});
          if(q.confirm) q.projects=q.projects.filter(p=>p.id!==args.projectId);
          return q.confirm;
        }
        if(command!=='store_call') throw new Error('Unexpected '+command);
        const {method,args:{project_id,op,include_archived},actor}=args;
        const board=boards[project_id];
        q.calls.push({method,op,actor,project_id});
        switch(method){
          case 'projects':return q.projects.filter(p=>include_archived||!p.archived);
          case 'creators':return {a:'Ana'};
          case 'tasks':return project_id==='p1'&&q.timeline?q.timeline:project_id==='p0'?[task,{...task,id:'b',number:2,title:'Legacy item'}]:[];
          case 'modules':return project_id==='p1'&&q.timeline?[{name:'Front desk',id:'area1'},{name:'Facilities',id:'area2'}]:[];
          case 'lanes':return [{id:'todo',name:'To do',status:'todo'}];
          case 'workspace':return structuredClone(board);
          case 'data_version':return 1;
          case 'workspace_people':{
            board.people??=[];
            if(op.kind==='person_add')board.people.push(op.name);
            if(op.kind==='person_remove')board.people=board.people.filter(n=>n!==op.name);
            return structuredClone(board);
          }
          case 'workspace_triage':{
            if(op.kind!=='triage'||(board.triage?.[op.id]?.revision??0)!==op.revision) throw new Error('Review the updated record.');
            board.triage??={};
            board.triage[op.id]={fields:op.fields,revision:op.revision+1};
            return structuredClone(board);
          }
          case 'workspace_note':{
            const existing=board.notes.find(n=>n.id===op.id);
            if(op.kind==='note_add'){
              board.notes.unshift({id:'n'+(++q.counter),author:actor,body:op.body,updated_at:Date.now(),revision:1});
            }else if(existing?.revision!==op.revision){
              throw new Error('This note changed.');
            }else if(op.kind==='note_edit'){
              Object.assign(existing,{body:op.body,revision:op.revision+1,updated_by:actor});
            }else board.notes=board.notes.filter(n=>n.id!==op.id);
            board.events.unshift({at:Date.now(),actor,action:op.kind});
            return structuredClone(board);
          }
          default:return [];
        }
      }
    };
  });
  await page.goto(server.resolvedUrls.local[0]);
  const loc=selector=>page.locator(selector);
  const ws=action=>loc('[data-ws='+action+']');
  const nav=name=>loc('.sidebar [data-page='+name+']').first().click();
  const action=name=>loc('[data-action='+name+']');
  const openProject=id=>loc('.project-nav[data-project='+id+']').click();
  const draft=loc('[name=workspace_note]');
  await action('collapse-sidebar').press('Enter');
  await expect(loc('#app-sidebar')).toBeHidden();
  await expect(action('expand-sidebar')).toBeFocused();
  await page.reload();
  await action('expand-sidebar').press('Space');
  await expect(loc('#app-sidebar')).toBeVisible();
  await nav('settings');
  await loc('#display-name').fill('Ben <img src=x>');
  await loc('#display-name').blur();
  await page.reload();
  await openProject('p0');
  await expect(loc('[data-task=a] .task-author')).toHaveText('Created by Ana');
  await expect(loc('[data-task=b] .task-author')).toHaveText('Created by Unknown');
  await loc('[data-task=a]').click();
  await expect(loc('.detail-top .task-author')).toContainText('Ana');
  await loc('#close-detail').click();
  console.log('PASS Sidebar keyboard, reload persistence, creator and legacy fallback on board and detail');
  await ws('notes').click();
  for(const body of ['First note','Next steps <img src=x>']){
    await draft.fill(body);
    await ws('save').click();
    await expect(draft).toHaveValue('');
  }
  await expect(loc('.ws-note')).toHaveCount(2);
  await expect(loc('.ws-note').first()).toContainText('Ben <img src=x>');
  await expect(loc('.ws-panel img')).toHaveCount(0);
  await page.screenshot({path:output+'/notes.png'});
  await ws('edit').first().click();
  await draft.fill('Draft in progress');
  await openProject('p1');
  await expect(loc('.ws-note')).toHaveCount(0);
  await openProject('p0');
  await expect(draft).toHaveValue('Draft in progress');
  await page.evaluate(()=>Object.assign(window.qa.boards.p0.notes[0],{body:'Other changes',revision:2}));
  await ws('save').click();
  await expect(loc('.ws-conflict')).toContainText('Other changes');
  await expect(draft).toHaveValue('Draft in progress');
  await expect(ws('save')).toBeDisabled();
  await ws('review').click();
  await ws('save').click();
  await expect(loc('.ws-note').first()).toContainText('Draft in progress');
  await page.evaluate(()=>window.qa.confirm=false);
  await ws('delete').first().click();
  await expect(loc('.ws-note')).toHaveCount(2);
  await page.evaluate(()=>window.qa.confirm=true);
  await ws('delete').first().click();
  await expect(loc('.ws-note')).toHaveCount(1);
  await ws('activity').click();
  await expect(loc('.ws-event')).toHaveCount(4);
  await expect(loc('.ws-event').first()).toContainText('Ben <img src=x> note_delete');
  console.log('PASS Notes, isolated drafts, stale revision conflict, deliberate re-save, delete confirmations, activity');
  await nav('overview');
  await action('project-settings').click();
  await page.evaluate(()=>window.qa.confirm=false);
  await loc('[data-delete-project=p0]').click();
  await expect(loc('[data-delete-project=p0]')).toBeVisible();
  await page.evaluate(()=>window.qa.confirm=true);
  await loc('[data-delete-project=p0]').click();
  await expect(loc('[data-project=p0]')).toHaveCount(0);
  await expect(loc('.project-nav[data-project=p1]')).toBeVisible();
  await nav('settings');
  await action('manage-projects').click();
  await loc('[data-delete-project=p2]').click();
  await expect(loc('[data-delete-project=p2]')).toHaveCount(0);
  expect(await page.evaluate(()=>window.qa.calls.filter(c=>c.command==='delete_project').map(c=>c.id))).toEqual(['p0','p0','p2']);
  expect(await page.evaluate(()=>window.qa.projects.map(p=>p.id))).toEqual(['p1']);
  console.log('PASS Active project cancel and confirm, archived deletion, unrelated project retained');
  await nav('home');
  await openProject('p1');
  await nav('overview');
  await expect(loc('.db-outlook')).toHaveAttribute('data-projection','empty');
  await page.evaluate(()=>{
    const day=n=>{const d=new Date();d.setHours(12,0,0,0);d.setDate(d.getDate()+n);return d;};
    const due=n=>{const d=day(n);return [d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-');};
    window.qa.timeline=['Confirm vendors','Create a visitor log','Issue entry badges','Check room keys','Review evacuation routes','Prepare handover'].map((title,i)=>({
      id:'row'+i,project_id:'p1',title,number:i+1,label_ids:[],kind:'task',lane_id:'todo',priority:'medium',notes:'',
      created_at:+day(-13),completed_at:i<3?+day(i*5-11):null,status:i<3?'done':i<5?'doing':'todo',
      due_date:due([-11,-7,-2,-1,1,4][i]),module_id:i%2?'area1':'area2'
    }));
  });
  await nav('home');await openProject('p1');await nav('overview');
  await expect(loc('[data-page="triage"] small')).toHaveText('3');
  await loc('[data-space-link=people]').click();
  const members=loc('.space-members');
  for(const name of ['Nica <img src=x>','Rex']){
    await page.getByLabel('Member name').fill(name);
    await page.getByRole('button',{name:'Add member'}).click();
    await expect(members.locator('ul')).toContainText(name);
  }
  await expect(members.locator('img')).toHaveCount(0);
  await expect(loc('[data-page=people] small')).toHaveText('2');
  await page.getByRole('button',{name:'Remove Nica <img src=x>'}).click();
  await page.getByLabel('Member name').fill('Nica Santos');
  await page.getByRole('button',{name:'Add member'}).click();
  await expect(members).toContainText('Nica Santos');
  await expect(loc('#toast')).not.toHaveClass(/visible/);
  await page.screenshot({path:output+'/people.png'});
  await nav('overview');
  await expect(loc('[data-space-link=people]')).toContainText('Rex');
  await action('collapse-sidebar').click();
  const projectView=page.getByLabel('Project view',{exact:true});
  await projectView.selectOption('people');
  await expect(members).toContainText('Rex');
  await expect(loc('#app-sidebar')).toBeHidden();
  await projectView.selectOption('overview');
  await action('expand-sidebar').click();
  await page.setViewportSize({width:1300,height:890});
  await expect(loc('#toast')).not.toHaveClass(/visible/);
  await expect(loc('[data-page=archive]')).toBeInViewport();
  await page.screenshot({path:output+'/space-overview.png'});
  await page.setViewportSize({width:1000,height:640});
  await projectView.selectOption('archive');
  await expect(loc('[data-page=archive]')).toBeInViewport({ratio:1});
  await projectView.selectOption('overview');
  await expect(loc('[data-space-link=triage]')).toContainText('3 need triage');
  await loc('[data-space-link=triage]').click();
  await expect(loc('[data-triage-open]')).toHaveCount(3);
  await nav('people');
  await page.evaluate(()=>window.qa.confirm=false);
  await page.getByRole('button',{name:'Remove Rex'}).click();
  await expect(members).toContainText('Rex');
  await page.evaluate(()=>window.qa.confirm=true);
  await page.getByRole('button',{name:'Remove Rex'}).click();
  await expect(members.locator('ul')).not.toContainText('Rex');
  await expect(members.getByRole('status')).toHaveText('Removed Rex');
  await expect(loc('[data-page=people] small')).toHaveText('1');
  await nav('overview');
  console.log('PASS Project members, escaped names, confirmation, independent triage counts and navigation');
  await expect(loc('.db-outlook')).toHaveAttribute('data-projection','forecast');
  await expect(loc('.db-outlook')).toContainText('14 days remaining');
  await expect(loc('.db-ring strong')).toHaveText('50%');
  await expect(loc('.db-metrics dd')).toHaveText(['6','3','2','3','1','2']);
  await expect(loc('.db-module b')).toHaveText(['1 / 3 · 33%','2 / 3 · 67%']);
  await page.setViewportSize({width:1440,height:1060});
  await loc('.dashboard').screenshot({path:output+'/forecast.png'});
  await loc('[data-dashboard=row3]').click();
  await expect(loc('#task-title')).toHaveValue('Check room keys');
  await loc('#close-detail').click();
  await nav('cycles');
  await expect(loc('[data-gantt]')).toHaveCount(6);
  await expect(loc('[data-gantt][data-state=done]')).toHaveCount(3);
  await expect(loc('[data-gantt=row3]')).toHaveAttribute('data-state','overdue');
  await loc('.gantt').screenshot({path:output+'/gantt.png'});
  await loc('[data-gantt=row4]').click();
  await expect(loc('#task-title')).toHaveValue('Review evacuation routes');
  console.log('PASS Local dashboard, 14-day forecast, deadline drilldown, Gantt late and complete rows and task navigation');
  await loc('#close-detail').click();
  await page.evaluate(()=>{
    window.qa.timeline[5].title='Reconcile settlement variance';
    window.qa.timeline[4].title='Review board pack';
    window.qa.timeline[3].title='Prepare controls report';
  });
  await page.setViewportSize({width:1000,height:640});
  await expect(loc('.sidebar [data-page=triage]')).toBeVisible();
  await nav('triage');
  const queue=loc('[data-triage-open]');
  const form=loc('#triage-dialog');
  await expect(queue).toHaveCount(3);
  await expect(queue.first()).toHaveAttribute('data-triage-open','row3');
  await loc('[data-triage-open=row5]').click();
  const saved={category:'reconciliation',risk:'critical',stage:'review',owner:'Mae',reviewer:'Joel',
    reference:'FIN-092',evidence:'DOC-44',action:'Confirm reconciling entries',follow_up:'2027-01-05'};
  for(const [key,value] of Object.entries(saved)){
    const field=form.locator('[name='+key+']');
    if(['category','risk','stage'].includes(key)) await field.selectOption(value);
    else await field.fill(value);
  }
  await page.screenshot({path:output+'/triage-form.png'});
  await form.getByRole('button',{name:'Save triage'}).click();
  await expect(form).toBeHidden();
  await nav('work');await nav('triage');
  await expect(queue.first()).toHaveAttribute('data-triage-open','row5');
  await page.setViewportSize({width:1440,height:980});
  await page.screenshot({path:output+'/triage.png'});
  await page.getByRole('combobox',{name:'Department'}).selectOption({label:'Finance'});
  await expect(queue).toHaveCount(1);
  await queue.click();
  for(const [key,value] of Object.entries(saved)) await expect(form.locator('[name='+key+']')).toHaveValue(value);
  console.log('PASS Local triage intake, critical risk ahead of overdue, Finance filter and persisted review details');
  expect(errors).toEqual([]);
}finally{await browser?.close();await server.close();}
