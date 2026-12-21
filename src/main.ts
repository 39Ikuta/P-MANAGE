import { badges, visibleWork, mountFilters, mountEnrollment, workflowSummary, historyHtml, mountEditor } from './workflow';
import './workflow.css';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { open, save, message, confirm } from '@tauri-apps/plugin-dialog';
import { readTextFile, writeTextFile } from '@tauri-apps/plugin-fs';
import { createIcons, UsersRound, House, Search, Plus, X, Inbox, FolderKanban, Layers, CircleDot, CircleCheck, CalendarClock, ArrowUpRight, ChevronDown, ChevronRight, ChevronsUp, Equal, Minus, AlarmClock, Bug, Diamond, Sparkles, SquareCheck, Box, CalendarDays, AlignLeft, Columns3, List, Ellipsis, ChartNoAxesCombined, Tags, Tag, Repeat2, Archive, Settings2, PanelLeft, Coffee, Pencil, Trash2, Download, Upload, HardDrive, History, SlidersHorizontal, ArchiveRestore, Pin, PinOff } from 'lucide';
const icons = { UsersRound, House, Search, Plus, X, Inbox, FolderKanban, Layers, CircleDot, CircleCheck, CalendarClock, ArrowUpRight, ChevronDown, ChevronRight, ChevronsUp, Equal, Minus, AlarmClock, Bug, Diamond, Sparkles, SquareCheck, Box, CalendarDays, AlignLeft, Columns3, List, Ellipsis, ChartNoAxesCombined, Tags, Tag, Repeat2, Archive, Settings2, PanelLeft, Coffee, Pencil, Trash2, Download, Upload, HardDrive, History, SlidersHorizontal, ArchiveRestore, Pin, PinOff };
import type { Project, Task, Lane, Label, Module, Cycle, Change } from './types';
import { escapeHtml as e, matchesTask, localDay, dueState } from './domain.mjs';
import './style.css';
import { dashboard } from './dashboard';
import { gantt } from './gantt';
import {mountOfflineChat, offlineAttachments} from './chat';
import { pageTitle, projectPages, workMetrics, type ProjectPage } from './project-pages';
import { mountPeople, spaceSummary } from './people';
import { mountWorkspace, type Workspace } from './workspace';
import { connectionMarkup, mountConnections, assistantMarkup, mountAssistant } from './ai';

const app = document.querySelector<HTMLDivElement>('#app')!;
const overlay = document.querySelector<HTMLDivElement>('#overlay')!;
const colors:Record<string,string> = {blue:'#315caa',indigo:'#5369ac',teal:'#24847b',green:'#458457',orange:'#bd7c36',pink:'#b56888',purple:'#8564a6',red:'#b85151'};
const icon=(name:string)=>`<i data-lucide="${name}" aria-hidden="true"></i>`;
const button=(action:string,text:string,ico='',cls='')=>`<button type="button" data-action="${action}" class="${cls}">${ico?icon(ico):''}${text}</button>`;
let projects:Project[]=[], allTasks:Task[]=[], tasks:Task[]=[], lanes:Lane[]=[], labels:Label[]=[], modules:Module[]=[], cycles:Cycle[]=[];
let project:Project|undefined, page='home', view=localStorage.getItem('p-manage-view')||'board', query='', filter='', selected:Task|undefined;
let scope='',scopeProject='';
let busy=false, historyTab=false;
let joined:import('./together').JoinedProject|undefined;
function sharedNavigation(){
 if(!joined) return '';
 const active=page==='shared';
 return `<button class="project-nav ${active?'selected':''}" data-shared-project ${active?'aria-expanded="true" aria-controls="shared-project-tabs"':''}>
 <span class="project-dot"></span><span>${e(joined.name)}</span><small>Shared</small>${active?icon('chevron-down'):''}</button>
 ${active?`<div id="shared-project-tabs" class="project-tabs">${projectTabs(joined.count,true)}</div>`:''}`;
}
function revealCurrentPage(){
 const active=app.querySelector<HTMLElement>('.project-tabs [aria-current=page]');
 const nav=app.querySelector<HTMLElement>('.sidebar nav');
 if(!nav||!active||!nav.clientHeight)return;
 const box=active.getBoundingClientRect(), bounds=nav.getBoundingClientRect();
 if(box.bottom>bounds.bottom)nav.scrollTop+=box.bottom-bounds.bottom+4;
 else if(box.top<bounds.top)nav.scrollTop-=bounds.top-box.top+4;
}
function syncSharedNavigation(){
 if(!joined||page!=='shared') return;
 const current=joined.page;
 for(const entry of app.querySelectorAll<HTMLButtonElement>('[data-shared-page]')){
   const active=entry.dataset.sharedPage===current;
   entry.classList.toggle('active',active);
   if(active) entry.setAttribute('aria-current','page');
   else entry.removeAttribute('aria-current');
 }
 for(const [id,n] of Object.entries({work:joined.count,people:joined.peopleCount})){
   const count=app.querySelector(`#shared-project-tabs [data-shared-page="${id}"] small`);
   if(count)count.textContent=String(n);
 }
 const viewPicker=app.querySelector<HTMLSelectElement>('#project-view');
 if(viewPicker)viewPicker.value=current;
 const crumb=app.querySelector('#project-breadcrumb');
 if(crumb&&crumb.textContent!==pageTitle(current)){
   crumb.textContent=pageTitle(current);
   revealCurrentPage();
 }
}
function sharedCard(){
 if(!joined) return '';
 return `<button class="project-card" data-shared-project>
   <div class="project-card-top"><span class="project-emblem" style="background:#24847b">${icon('users-round')}</span>
   <span class="task-id">Shared</span>${icon('arrow-up-right')}</div>
   <h3>${e(joined.name)}</h3><p>${joined.hostedId?'You’re hosting this project. Changes save here.':`Shared by ${e(joined.host)}. Changes save on their computer.`}</p>
   <div class="project-card-bottom">Return to shared work items</div></button>`;
}
async function showShared(){
 if(!joined||page==='shared') return;
 project=undefined;selected=undefined;page='shared';query='';filter='';
 joined.navigate('work');
 await render();
 window.scrollTo(0,0);
}
let closeOffline: (()=>void)|undefined;
function showOffline(){
 if(!joined && !closeOffline) closeOffline=mountOfflineChat();
}
async function openTogether(initial?:import('./together').TogetherState){
 if(joined) return showShared();
 const {launchTogether}=await import('./together');
 closeOffline?.();closeOffline=undefined;
 const session=await launchTogether(projects,allTasks,project?.id,drafts,syncSharedNavigation,initial);
 if(typeof session==='string'){
   showOffline();
   await reload();
   if(session) notify(session);
   return;
 }
 joined=session;
 // A remote ID must never enter a local command, export, AI context or draft map.
 void session.ended.then(async notice=>{
   if(joined!==session) return;
   joined=undefined;
   showOffline();
   if(session.hostedId||page==='shared'||page==='home'){
     if(page==='shared') page='home';
     await reload();
   }else{
     app.querySelector('[data-shared-project]')?.remove();
     const label=app.querySelector('[data-action=together] span');
     if(label) label.textContent='Collaborate';
   }
   if(notice) notify(notice);
 });
 if(initial){
   // On a WebView refresh, rebuild the personal navigation only after approval.
   projects=await call<Project[]>('projects',{include_archived:false});
 }
 if(joined===session){
   if(session.hostedId){
     projects=projects.filter(p=>p.id!==session.hostedId);
     allTasks=allTasks.filter(t=>t.project_id!==session.hostedId);
   }
   await showShared();
 }
}
const drafts=new Map<string,Task>();
let pins:{id:string;kind:string;item_id:string}[]=[];
let creators:Workspace['creators']={};
let workspace:Workspace|undefined;
type LocalPanel={node:HTMLElement;panel:ReturnType<typeof mountWorkspace>};
const localPanels=new Map<string,LocalPanel>();
let settings:Record<string,string>={displayName:'Local user',theme:'light',density:'comfortable',...JSON.parse(localStorage.getItem('p-manage-settings')||'{}')};

async function call<T>(method:string,args:Record<string,unknown>={}):Promise<T>{
  if(!isTauri()) throw new Error('Open the p-manage Windows application to use the local Rust database. Run npm run tauri dev.');
  return invoke<T>('store_call',{method,args,actor:settings.displayName||'Local user'});
}
function notify(text:string,error=false){const t=document.querySelector<HTMLDivElement>('#toast')!;t.textContent=text;t.className=`visible ${error?'error':''}`;setTimeout(()=>t.className='',5000);}
async function safely(fn:()=>Promise<unknown>){if(busy)return;busy=true;try{await fn();}catch(err){notify(String(err),true);}finally{busy=false;}}
function color(value:string){return /^#[0-9a-f]{6}$/i.test(value)?value:colors[value]||colors.blue;}
async function reload(){
 projects=(await call<Project[]>('projects',{include_archived:false})).filter(p=>p.id!==joined?.hostedId);
 allTasks=(await Promise.all(projects.map(p=>call<Task[]>('tasks',{project_id:p.id})))).flat();
 creators=await call<Workspace['creators']>('creators');
 if(project){
   project=projects.find(p=>p.id===project!.id);
   if(!project){page='home';selected=undefined;}
 }
 if(scopeProject!==(project?.id??'')){scopeProject=project?.id??'';scope='';query='';filter='';}
 workspace=project?await call<Workspace>('workspace',{project_id:project.id}):undefined;
 for(const [id,{panel}] of localPanels){
   if(id!==joined?.hostedId&&(!projects.some(p=>p.id===id)||(!panel.dirty()&&id!==project?.id))) localPanels.delete(id);
 }
 if(project){[lanes,labels,modules,cycles]=await Promise.all([call<Lane[]>('lanes',{project_id:project.id}),call<Label[]>('labels',{project_id:project.id}),call<Module[]>('modules',{project_id:project.id}),call<Cycle[]>('cycles',{project_id:project.id})]);tasks=allTasks.filter(t=>t.project_id===project!.id);pins=await call('pins',{project_id:project.id});}
 if(selected)selected=allTasks.find(t=>t.id===selected!.id);
 await render();
}
function nav(id:string,label:string,ico:string,count?:number,shared=false){
 const active=(shared?joined?.page:page)===id;
 return `<button class="nav ${active?'active':''}" ${active?'aria-current="page"':''} ${shared?'data-shared-page':'data-page'}="${id}">${icon(ico)}<span>${label}</span>${count!==undefined?`<small>${count}</small>`:''}</button>`;
}
function projectViewPicker(){
 const current=page==='shared'?joined?.page:page;
 if(!projectPages.some(([id])=>id===current))return `<span id="project-breadcrumb">${e(page==='ai'?'AI assistant':page[0].toUpperCase()+page.slice(1))}</span>`;
 return `<label class="project-picker">
   <span id="project-breadcrumb">${pageTitle(current as ProjectPage)}</span>${icon('chevron-down')}
   <select id="project-view" aria-label="Project view" title="Switch project view">
     ${projectPages.map(([id,label])=>`<option value="${id}" ${current===id?'selected':''}>${label}</option>`).join('')}
   </select>
 </label>`;
}
function projectTabs(count:number,shared=false){
 const counts:Partial<Record<ProjectPage,number>>={work:count,
   people:shared?0:workspace?.people?.length??0};
 return projectPages.map(([id,title,ico])=>nav(id,title,ico,counts[id],shared)).join('');
}
function heading(title:string,sub:string,actions=''){return `<header class="page-header"><div><div class="eyebrow">${project?e(project.key)+' / PROJECT SPACE':'YOUR OFFICE, IN ORDER'}</div><h1>${e(title)}</h1><p>${e(sub)}</p></div><div class="header-actions">${actions}</div></header>`;}
function stats(items:Task[]){return `<div class="stats">${workMetrics(items).map(([name,count,ico])=>`<div class="stat">${icon(String(ico))}<span>${name}</span><strong>${count}</strong></div>`).join('')}</div>`;}
function empty(title:string,description:string,action='new-task',label='Create work item'){return `<div class="empty">${icon('inbox')}<h2>${e(title)}</h2><p>${e(description)}</p>${button(action,label,'plus','primary')}</div>`;}
function taskAuthor(t:Task){
 const creator=Object.hasOwn(creators,t.id)&&creators[t.id]||'Unknown';
 return `<span class="task-author" title="Created by ${e(creator)}">Created by ${e(creator)}</span>`;
}
function taskCard(t:Task,compact=false){const p=projects.find(p=>p.id===t.project_id),mod=modules.find(m=>m.id===t.module_id);return `<button class="task-card ${compact?'compact':''}" data-task="${e(t.id)}" draggable="true"><div class="card-top"><span class="task-id">${e(p?.key)}-${t.number}</span><span class="priority ${e(t.priority)}" title="${e(t.priority)} priority">${icon(t.priority==='urgent'?'alarm-clock':t.priority==='high'?'chevrons-up':t.priority==='medium'?'equal':t.priority==='low'?'chevron-down':'minus')}</span></div><span class="task-title">${icon(t.kind==='bug'?'bug':t.kind==='feature'?'diamond':t.kind==='improvement'?'sparkles':'square-check')}${e(t.title)}</span>${!compact?taskAuthor(t):''}${compact?`<span class="muted">${e(p?.name)} · ${e(t.status)}${taskAuthor(t)}</span>`:''}${workspace&&project?.id===t.project_id?badges(tasks,workspace,t):''}<div class="card-labels">${t.label_ids.map(id=>labels.find(l=>l.id===id)).filter((l):l is Label=>!!l).map(l=>`<span class="label"><span style="background:${color(l.color)}"></span>${e(l.name)}</span>`).join('')}</div><div class="card-bottom">${mod?`<span>${icon('box')}${e(mod.name)}</span>`:'<span></span>'}${t.due_date?`<span class="${dueState(t)}">${icon('calendar-days')}${e(new Date(t.due_date+'T12:00:00').toLocaleDateString('en-PH',{month:'short',day:'numeric'}))}</span>`:''}${t.notes?icon('align-left'):''}</div></button>`;}
function workView(){const items=visibleWork(tasks,workspace!,project!.key,settings.displayName,{scope,priority:filter,query},labels,modules);return heading('Work items',project?.notes||'A clear view of what needs to happen next.',button('new-task','New work item','plus','primary'))+`<div class="workspace-slot"></div><div class="toolbar"><div class="segmented">${button('view-board','Board','columns-3',view==='board'?'selected':'')}${button('view-list','List','list',view==='list'?'selected':'')}</div><div class="toolbar-spacer"></div><label class="search-inline">${icon('search')}<input id="filter-query" aria-label="Filter work items" placeholder="Filter work items…" value="${e(query)}"></label><select id="priority-filter" aria-label="Filter priority"><option value="">All priorities</option>${['urgent','high','medium','low','none'].map(p=>`<option ${p===filter?'selected':''}>${p}</option>`).join('')}</select>${button('new-lane','Add lane','plus')}</div><div class="wf-filter"></div>`+(view==='board'?`<div class="board">${lanes.map(l=>`<section class="lane" data-lane="${e(l.id)}"><div class="lane-heading"><span class="status-dot ${l.status}"></span><h2>${e(l.name)}</h2><span class="count">${items.filter(t=>t.lane_id===l.id).length}</span><button data-lane-edit="${e(l.id)}" class="icon-button" aria-label="Edit ${e(l.name)} lane">${icon('ellipsis')}</button><button data-add-lane="${e(l.id)}" class="icon-button" aria-label="Add to ${e(l.name)}">${icon('plus')}</button></div><div class="lane-cards">${items.filter(t=>t.lane_id===l.id).map(t=>taskCard(t)).join('')}</div><button class="lane-add" data-add-lane="${e(l.id)}">${icon('plus')} Add work item</button></section>`).join('')}</div>`:items.length?`<div class="task-list">${items.map(t=>taskCard(t,true)).join('')}</div>`:empty('Nothing here yet','Create a work item, or adjust your filters.'));}
function homeView(){const active=allTasks.filter(t=>t.status!=='done');return heading('Good work starts here.','Your projects, priorities, and next steps. All in one place.',button('new-project','New project','plus','primary'))+stats(allTasks)+`<div class="section-heading"><h2>Project spaces <span>${projects.length+(joined?1:0)}</span></h2><span class="muted">A place for every piece of work</span></div>`+(projects.length||joined?`<div class="project-grid">${sharedCard()}${projects.map(p=>{const ts=allTasks.filter(t=>t.project_id===p.id),done=ts.filter(t=>t.status==='done').length;return `<button class="project-card" data-project="${e(p.id)}"><div class="project-card-top"><span class="project-emblem" style="background:${color(p.theme_colors[0]||p.color)}">${e(p.icon==='folder'?'':p.icon)||icon('folder-kanban')}</span><span class="task-id">${e(p.key)}</span>${icon('arrow-up-right')}</div><h3>${e(p.name)}</h3><p>${e(p.notes||'Plan, organize, and move work forward.')}</p><div class="progress"><span style="width:${ts.length?done/ts.length*100:0}%"></span></div><div class="project-card-bottom"><span>${ts.length} work items</span><span>${done} completed</span></div></button>`;}).join('')}</div>`:empty('Make room for your next project','Create a project space to start organizing your office work.','new-project','Create your first project'))+`<div class="section-heading"><h2>Needs your attention <span>${active.length}</span></h2></div>`+(active.length?`<div class="task-list">${[...active].sort((a,b)=>(a.due_date||'9999').localeCompare(b.due_date||'9999')).slice(0,12).map(t=>taskCard(t,true)).join('')}</div>`:`<div class="quiet-state">${icon('coffee')}You’re all caught up. New priorities will appear here.</div>`);}
function overviewView(){
 return heading(project!.name,project!.notes||'Project progress and delivery outlook',button('project-settings','Project settings','settings-2'))
   +spaceSummary(workspace!)+workflowSummary(tasks,workspace!,project!.key)+dashboard(tasks,modules,lanes,project!.key)+'<div class="workspace-slot"></div>'
   +`<div class="project-facts"><span>Project key <b>${e(project!.key)}</b></span><span>Created <b>${new Date(project!.created_at).toLocaleDateString()}</b></span></div>`;
}
function collectionsView(){const type=page==='labels'?'label':page==='modules'?'module':'cycle',items=type==='label'?labels:type==='module'?modules:cycles;return heading(page[0].toUpperCase()+page.slice(1),type==='label'?'A little structure goes a long way.':type==='module'?'Group related work around a shared outcome.':'Plan focused periods of work.',button('new-'+type,'New '+type,'plus','primary'))+(type==='cycle'?gantt(tasks,cycles,project!.key,workspace):'')+(items.length?`<div class="collection-list">${items.map(item=>{const related=tasks.filter(t=>type==='label'?t.label_ids.includes(item.id):type==='module'?t.module_id===item.id:t.cycle_id===item.id);return `<div class="collection-row"><span class="project-emblem" style="background:${'color' in item?color(item.color):'var(--accent)'}">${icon(type==='label'?'tag':type==='module'?'box':'repeat-2')}</span><div><h3>${e(item.name)}</h3><p>${'description' in item?e(item.description):'start_date' in item?e(item.start_date)+' → '+e(item.end_date):'Reusable project label'}</p></div><span class="muted">${related.filter(t=>t.status==='done').length}/${related.length} completed</span><button data-collection-edit="${e(item.id)}" data-type="${type}" class="icon-button" aria-label="Edit ${e(item.name)}">${icon('pencil')}</button><button data-collection-delete="${e(item.id)}" data-type="${type}" class="icon-button danger" aria-label="Delete ${e(item.name)}">${icon('trash-2')}</button></div>`;}).join('')}</div>`:empty('No '+page+' yet','Organize work in a way that makes sense for this project.','new-'+type,'Create '+type));}
function settingsView(){return heading('Make yourself at home.','Small preferences for a better working day.')+`<div class="settings-grid"><section class="surface"><h2>Local profile</h2><label>Display name<input id="display-name" maxlength="32" value="${e(settings.displayName)}" placeholder="Local user"><span class="muted">Shown on new tasks, notes and activity on this computer.</span></label><h2>Appearance</h2><label>Theme<select aria-label="Theme" id="theme-setting">${['light','dark','system'].map(v=>`<option ${settings.theme===v?'selected':''}>${v}</option>`).join('')}</select></label><label>Card density<select aria-label="Card density" id="density-setting">${['comfortable','compact'].map(v=>`<option ${settings.density===v?'selected':''}>${v}</option>`).join('')}</select></label><h2>Your data</h2><p class="muted">Your work stays in a local SQLite database. A daily JSON backup and a backup before every import protect your records.</p><div class="setting-buttons">${button('export-all','Export workspace','download')}${button('import','Import JSON','upload')}${button('manage-projects','Manage archived projects','archive')}</div></section><section class="surface about"><span class="brand-mark large"><b></b><b></b><b></b></span><h2>p-manage</h2><p>Pinoy Management Office Board</p><strong>Developed by: PNSLAI Dev Team</strong><p class="muted">Version 0.5.0 · Windows · Tauri v2 + Rust</p><hr><p>© 2026 PNSLAI Dev Team</p>${button('app-info','Storage & application details','hard-drive')}<div class="shortcut-list"><span>Search everything <kbd>Ctrl K</kbd></span><span>New work item <kbd>Ctrl N</kbd></span><span>Home <kbd>Ctrl 0</kbd></span><span>Export workspace <kbd>Ctrl Shift E</kbd></span><span>Close panel <kbd>Esc</kbd></span></div></section></div>`+connectionMarkup();}
async function render(){
 const theme=project&&project.theme_mode!=='auto'?project.theme_mode:settings.theme;const dark=theme==='dark'||(theme==='system'&&matchMedia('(prefers-color-scheme: dark)').matches);document.documentElement.dataset.theme=dark?'dark':'light';document.documentElement.dataset.density=settings.density;document.documentElement.style.setProperty('--project-accent',color(project?.theme_colors[0]||project?.color||'blue'));
 // Park the live board between renders. Polling and unsaved drafts survive local navigation.
 if(joined && app.contains(joined.root)){
   joined.root.close();
   document.body.append(joined.root);
 }
 app.innerHTML=`<aside id="app-sidebar" class="sidebar"><button class="brand" data-page="home"><span class="brand-mark"><b></b><b></b><b></b></span><span>p-manage<small>OFFICE BOARD</small></span></button><button class="global-search" data-action="search">${icon('search')}<span>Search anything</span><kbd>Ctrl K</kbd></button><nav>${nav('home','Home','house',allTasks.filter(t=>t.status==='doing').length)}${nav('ai','AI assistant','sparkles')}<div class="sidebar-heading">PROJECT SPACES<button data-action="new-project" class="icon-button" aria-label="New project">${icon('plus')}</button></div><div class="project-navigation">${sharedNavigation()}${projects.map(p=>`<button class="project-nav ${project?.id===p.id?'selected':''}" data-project="${e(p.id)}"><span class="project-dot" style="background:${color(p.theme_colors[0]||p.color)}"></span><span>${e(p.name)}</span>${project?.id===p.id?icon('chevron-down'):''}</button>${project?.id===p.id?`<div class="project-tabs">${projectTabs(tasks.length)}${pins.filter(pin=>pin.kind==='task').map(pin=>{const t=tasks.find(t=>t.id===pin.item_id);return t?`<button class="nav" data-task="${e(t.id)}">${icon('pin')}<span>${e(t.title)}</span></button>`:'';}).join('')}</div>`:''}`).join('')}</div></nav><div class="sidebar-bottom"><div class="local-status"><span></span>${page==='shared'?(joined?.hostedId?'Hosting <small>Saved on this device</small>':'Shared workspace <small>Saved on the host</small>'):'Local workspace <small>Saved on this device</small>'}</div>${nav('settings','Settings','settings-2')}<div class="developer">Developed by:<br><b>PNSLAI Dev Team</b></div></div></aside><main><div class="topbar"><div><button type="button" class="icon-button" id="sidebar-toggle" aria-controls="app-sidebar">${icon('panel-left')}</button><span>${page==='shared'?e(joined?.name):project?e(project.name):'Workspace'}</span>${icon('chevron-right')}${projectViewPicker()}</div><div><span class="today">${new Date().toLocaleDateString('en-PH',{weekday:'short',month:'short',day:'numeric'})}</span>${page==='shared'?'':button('together',joined?`<span aria-live="polite">${e(joined.root.dataset.returnLabel||'Shared project')}</span>`:'Collaborate','users-round')}</div></div><div class="page-content">${page==='shared'?'':page==='home'?homeView():page==='work'?workView():page==='overview'?overviewView():page==='people'?heading('People','Manage membership for this project space.')+'<section id="project-people"></section>':['modules','labels','cycles'].includes(page)?collectionsView():page==='settings'?settingsView():page==='ai'?assistantMarkup():heading('Archive','Archived work stays here, with its history.')+'<div id="archived-content"></div>'}</div><footer><span>Pinoy Management Office Board</span><span>Thoughtful work. Steady progress.</span></footer></main><div id="detail"></div>`;
 createIcons({icons});bind();revealCurrentPage();
 for(const entry of app.querySelectorAll<HTMLButtonElement>('[data-shared-project]')){
   entry.onclick=()=>{
     const tabs=app.querySelector<HTMLElement>('#shared-project-tabs');
     if(!tabs) return void safely(showShared);
     tabs.hidden=!tabs.hidden;
     entry.setAttribute('aria-expanded',String(!tabs.hidden));
   };
 }
 if(page==='shared'&&joined){
   app.querySelector('.page-content')!.append(joined.root);
   joined.root.show();
   for(const tab of app.querySelectorAll<HTMLButtonElement>('[data-shared-page]')){
     tab.onclick=()=>joined?.navigate(tab.dataset.sharedPage as ProjectPage);
   }
   syncSharedNavigation();
   revealCurrentPage();
   return;
 }
 if(page==='overview'){
   for(const link of app.querySelectorAll<HTMLButtonElement>('[data-space-link]')){
     link.onclick=()=>void safely(async()=>{page=link.dataset.spaceLink!;selected=undefined;await reload();window.scrollTo(0,0);});
   }
 }
 if(page==='people'&&project&&workspace){
   const project_id=project.id;
   const root=app.querySelector<HTMLElement>('#project-people')!;
   function drawMembers(){
     mountPeople(root,workspace?.people??[],async op=>{
       const updated=await call<Workspace>('workspace_people',{project_id,op});
       if(!root.isConnected)return;
       workspace=updated;
       app.querySelector('[data-page=people] small')!.textContent=String(updated.people?.length??0);
       drawMembers();
     });
     if(!joined&&workspace)mountEnrollment(root,workspace,async(name,password,previous)=>{
       await invoke('reviewer_enroll',{projectId:project_id,name,password,previous,actor:settings.displayName||'Local user'});
       if(!root.isConnected)return;
       await reload();
       notify('Reviewer saved');
     });
     else if(joined&&!root.querySelector('.wf-enroll-tip'))root.insertAdjacentHTML('beforeend','<p class="wf-enroll-tip">End sharing before enrolling reviewers.</p>');
   }
   drawMembers();
 }
 const slot=app.querySelector<HTMLElement>('.workspace-slot');
 if(slot&&project&&workspace) attachPanel(slot,project.id,workspace);
 if(page==='settings')await mountConnections(app);
 if(page==='ai')await mountAssistant(app,projects,project?.id,id=>[...drafts.values()].some(t=>t.project_id===id),async()=>{await reload();});
 if(page==='archive'&&project){const archived=await call<Task[]>('archived_tasks',{project_id:project.id}),target=document.querySelector('#archived-content');if(target)target.innerHTML=archived.length?`<div class="collection-list">${archived.map(t=>`<div class="collection-row"><span class="task-id">${e(project!.key)}-${t.number}</span><strong>${e(t.title)}</strong><button data-restore="${e(t.id)}">${icon('archive-restore')}Restore</button></div>`).join('')}</div>`:'<div class="quiet-state">No archived work items.</div>';app.querySelectorAll<HTMLButtonElement>('#archived-content [data-restore]').forEach(b=>b.onclick=()=>void safely(async()=>{await call('restore_task',{id:b.dataset.restore});await reload();notify('Work item restored');}));createIcons({icons});}
 if(selected)await renderDetail();
}
function attachPanel(slot:HTMLElement,project_id:string,data:Workspace){
 let local=localPanels.get(project_id);
 if(!local){
   const node=document.createElement('section');
   node.setAttribute('aria-label','Workspace notes and activity');
   const panel=mountWorkspace(node,data,async op=>{
     if(busy) throw new Error('Wait for the current action to finish.');
     busy=true;
     try{
       workspace=await call<Workspace>('workspace_note',{project_id,op});
       panel.update(workspace);
     }catch(err){
       if(String(err).includes('This note changed')){
         workspace=await call<Workspace>('workspace',{project_id});
         panel.update(workspace);
       }
       throw err;
     }finally{busy=false;}
   },id=>void safely(async()=>{
     const task=tasks.find(t=>t.id===id);
     if(!task){notify('This item is no longer active. Check Archive.');return;}
     selected=task;historyTab=true;await renderDetail();
   }));
   local={node,panel};
   localPanels.set(project_id,local);
 }else local.panel.update(data);
 slot.append(local.node);
}
function bind(){
 for(const b of app.querySelectorAll<HTMLElement>('[data-gantt],[data-dashboard]')){
   b.onclick=()=>void safely(async()=>{
     selected=tasks.find(t=>t.id===(b.dataset.gantt??b.dataset.dashboard));
     historyTab=false;
     await renderDetail();
   });
 }
 const picker=app.querySelector<HTMLSelectElement>('#project-view');
 if(picker)picker.onchange=()=>{
   const next=picker.value as ProjectPage;
   if(page==='shared'){joined?.navigate(next);return;}
   void safely(async()=>{page=next;selected=undefined;await reload();window.scrollTo(0,0);app.querySelector<HTMLSelectElement>('#project-view')?.focus({preventScroll:true});});
 };
 const sidebar=app.querySelector<HTMLElement>('#app-sidebar')!;
 const toggle=app.querySelector<HTMLButtonElement>('#sidebar-toggle')!;
 function syncSidebar(){
   const collapsed=settings.sidebar==='collapsed';
   sidebar.hidden=collapsed;
   toggle.dataset.action=collapsed?'expand-sidebar':'collapse-sidebar';
   toggle.title=collapsed?'Expand sidebar':'Collapse sidebar';
   toggle.setAttribute('aria-label',toggle.title);
   toggle.setAttribute('aria-expanded',String(!collapsed));
 }
 syncSidebar();
 const name=app.querySelector<HTMLInputElement>('#display-name');
 if(name) name.onchange=()=>{
   settings.displayName=name.value=name.value.trim()||'Local user';
   localStorage.setItem('p-manage-settings',JSON.stringify(settings));
 };
 document.querySelectorAll<HTMLElement>('[data-page]').forEach(b=>b.onclick=()=>void safely(async()=>{page=b.dataset.page!;selected=undefined;if(page==='home'||page==='settings')project=undefined;await reload();window.scrollTo(0,0);}));
 document.querySelectorAll<HTMLElement>('[data-project]').forEach(b=>b.onclick=()=>void safely(async()=>{project=projects.find(p=>p.id===b.dataset.project);page='work';query='';filter='';selected=undefined;await reload();}));
 document.querySelectorAll<HTMLElement>('[data-action]').forEach(b=>b.onclick=()=>void safely(()=>action(b.dataset.action!)));
 toggle.onclick=()=>{
   settings.sidebar=sidebar.hidden?'expanded':'collapsed';
   localStorage.setItem('p-manage-settings',JSON.stringify(settings));
   syncSidebar();
   revealCurrentPage();
   toggle.focus();
 };
 document.querySelectorAll<HTMLElement>('[data-task]').forEach(b=>{b.onclick=()=>void safely(async()=>{const t=allTasks.find(t=>t.id===b.dataset.task);if(t&&project?.id!==t.project_id){project=projects.find(p=>p.id===t.project_id);page='work';await reload();}selected=t;historyTab=false;await renderDetail();});b.ondragstart=ev=>{ev.dataTransfer?.setData('text/plain',b.dataset.task!);if(ev.dataTransfer)ev.dataTransfer.effectAllowed='move';};});
 document.querySelectorAll<HTMLElement>('[data-lane]').forEach(l=>{l.ondragover=ev=>{ev.preventDefault();l.classList.add('drag-over');};l.ondragleave=()=>l.classList.remove('drag-over');l.ondrop=ev=>{ev.preventDefault();l.classList.remove('drag-over');const id=ev.dataTransfer?.getData('text/plain');if(id)void safely(async()=>{const card=(ev.target as HTMLElement).closest<HTMLElement>('[data-task]'),inLane=tasks.filter(t=>t.lane_id===l.dataset.lane&&t.id!==id),index=card?Math.max(0,inLane.findIndex(t=>t.id===card.dataset.task)):inLane.length;await call('move_task',{id,lane_id:l.dataset.lane,index});await reload();});};});
 document.querySelectorAll<HTMLElement>('[data-add-lane]').forEach(b=>b.onclick=()=>newTask(b.dataset.addLane));
 document.querySelectorAll<HTMLElement>('[data-lane-edit]').forEach(b=>b.onclick=()=>laneDialog(lanes.find(l=>l.id===b.dataset.laneEdit)));
 document.querySelectorAll<HTMLElement>('[data-collection-edit]').forEach(b=>b.onclick=()=>collectionDialog(b.dataset.type!,b.dataset.collectionEdit));
 document.querySelectorAll<HTMLElement>('[data-collection-delete]').forEach(b=>b.onclick=()=>void safely(async()=>{if(await confirm('Delete this '+b.dataset.type+'? Associated work items will be kept.',{title:'p-manage',kind:'warning'})){await call('delete_'+b.dataset.type,{id:b.dataset.collectionDelete});await reload();}}));
 const search=document.querySelector<HTMLInputElement>('#filter-query');if(search)search.oninput=()=>{const pos=search.selectionStart;query=search.value;void render().then(()=>{const n=document.querySelector<HTMLInputElement>('#filter-query');n?.focus();n?.setSelectionRange(pos,pos);});};
 const filters=app.querySelector<HTMLElement>('.wf-filter');
 if(filters&&page==='work'&&project)mountFilters(filters,'local:'+project.id,()=>({scope,query,priority:filter}),f=>{
   scope=f.scope;query=f.query;filter=f.priority;void render();
 });
 const pf=document.querySelector<HTMLSelectElement>('#priority-filter');if(pf)pf.onchange=()=>{filter=pf.value;void render();};
 for(const [id,key] of [['theme-setting','theme'],['density-setting','density']]){const el=document.getElementById(id) as HTMLSelectElement|null;if(el)el.onchange=()=>{settings[key]=el.value;localStorage.setItem('p-manage-settings',JSON.stringify(settings));void render();};}
}
async function action(name:string){switch(name){
case 'together': return openTogether();
case 'new-project':projectDialog();break;case 'project-settings':projectDialog(project);break;case 'new-task':if(project)newTask();else notify('Select a project first.');break;case 'new-lane':laneDialog();break;case 'new-label':collectionDialog('label');break;case 'new-module':collectionDialog('module');break;case 'new-cycle':collectionDialog('cycle');break;case 'view-board':case 'view-list':view=name.slice(5);localStorage.setItem('p-manage-view',view);await render();break;case 'search':searchDialog();break;case 'export-all':await exportData();break;case 'import':await importData();break;case 'app-info':{const info=await invoke<Record<string,string>>('app_info');await message(`p-manage ${info.version}\n${info.developer}\n\nData: ${info.data_directory}\nBackups: ${info.data_directory}\\backups`,{title:'About p-manage'});break;}case 'manage-projects':await manageProjects();break;}}
let focusBeforeDialog:HTMLElement|null=null;
function dialog(title:string,body:string,onSave:(data:FormData)=>Promise<void>,submit='Save'){
 focusBeforeDialog=document.activeElement as HTMLElement;
 overlay.innerHTML=`<div class="scrim"><section class="dialog" role="dialog" aria-modal="true" aria-label="${e(title)}"><form><div class="dialog-heading"><h2>${e(title)}</h2><button type="button" class="icon-button" data-close aria-label="Close">${icon('x')}</button></div>${body}<div class="form-error" role="alert"></div><div class="dialog-actions"><button type="button" data-close>Cancel</button><button type="submit" class="primary">${e(submit)}</button></div></form></section></div>`;
 const form=overlay.querySelector('form')!;form.onsubmit=async ev=>{ev.preventDefault();const btn=form.querySelector<HTMLButtonElement>('[type=submit]')!;btn.disabled=true;try{await onSave(new FormData(form));closeDialog();await reload();}catch(err){form.querySelector('.form-error')!.textContent=String(err);btn.disabled=false;}};overlay.querySelectorAll<HTMLElement>('[data-close]').forEach(b=>b.onclick=closeDialog);trapDialog();createIcons({icons});setTimeout(()=>overlay.querySelector<HTMLInputElement>('input,textarea,select')?.focus(),20);
}
function trapDialog(){overlay.onkeydown=ev=>{if(ev.key==='Escape'){ev.preventDefault();closeDialog();}if(ev.key==='Tab'){const nodes=[...overlay.querySelectorAll<HTMLElement>('button,input,textarea,select,[tabindex="0"]')].filter(el=>!el.hasAttribute('disabled')),first=nodes[0],last=nodes.at(-1);if(ev.shiftKey&&document.activeElement===first){ev.preventDefault();last?.focus();}else if(!ev.shiftKey&&document.activeElement===last){ev.preventDefault();first?.focus();}}};}
function closeDialog(){overlay.innerHTML='';focusBeforeDialog?.focus();}
function field(label:string,name:string,value='',type='text',required=false){return `<label>${e(label)}<input name="${name}" type="${type}" value="${e(value)}" ${required?'required':''} ${type==='text'?'maxlength="250"':''}></label>`;}
function options<T extends {id:string;name:string}>(items:T[],value:string|null){return `<option value="">None</option>`+items.map(i=>`<option value="${e(i.id)}" ${i.id===value?'selected':''}>${e(i.name)}</option>`).join('');}
function projectDialog(p?:Project){dialog(p?'Project settings':'Create a project space',field('Project name','name',p?.name,'text',true)+field('Project key','key',p?.key)+`<label>Description<textarea name="notes" rows="3">${e(p?.notes)}</textarea></label><div class="form-grid">${field('Project icon (emoji)','icon',p?.icon==='folder'?'':p?.icon)}${field('Project color','color',p?.theme_colors[0]||color(p?.color||'blue'),'color')}</div><label>Project appearance<select aria-label="Project appearance" name="theme_mode">${['auto','light','dark'].map(v=>`<option ${v===p?.theme_mode?'selected':''}>${v}</option>`).join('')}</select></label>${p?field('Sidebar position','position',String(projects.findIndex(x=>x.id===p.id)+1),'number'):''}${p?`<div class="setting-buttons"><button type="button" id="project-export">${icon('download')}Export project JSON</button><label class="checkbox"><input name="archived" type="checkbox">Archive this project</label>${deleteButton(p)}</div>`:''}`,async d=>{const name=String(d.get('name')).trim(),key=String(d.get('key')).trim().toUpperCase(),tint=String(d.get('color'));if(p){await call('update_project',{project:{...p,name,key:key||p.key,notes:String(d.get('notes')),icon:String(d.get('icon')),theme_mode:String(d.get('theme_mode')),theme_colors:[tint]}});await call('move_project',{id:p.id,index:Math.max(0,Number(d.get('position'))-1)});if(d.get('archived')){await call('set_project_archived',{id:p.id,archived:true});project=undefined;page='home';selected=undefined;}}else{project=await call<Project>('create_project_from',{draft:{name,key,icon:String(d.get('icon')),color:'blue',theme_colors:[tint],theme_mode:String(d.get('theme_mode')),theme_intensity:50,theme_grain:0}});if(d.get('notes'))project=await call<Project>('update_project',{project:{...project,notes:String(d.get('notes'))}});page='work';}},p?'Save changes':'Create project');const b=document.querySelector<HTMLButtonElement>('#project-export');if(b)b.onclick=()=>void safely(()=>exportData(true));if(p) bindDeletion([p]);}
function newTask(laneId?:string){if(!project)return;dialog('New work item',field('Title','title','','text',true)+`<label>Lane<select aria-label="Lane" name="lane_id">${lanes.map(l=>`<option value="${e(l.id)}" ${l.id===laneId?'selected':''}>${e(l.name)}</option>`).join('')}</select></label><div class="form-grid"><label>Priority<select aria-label="Priority" name="priority">${['none','low','medium','high','urgent'].map(v=>`<option>${v}</option>`).join('')}</select></label>${field('Due date','due_date','','date')}</div><label>Notes<textarea name="notes" rows="4" placeholder="Context, next steps, or a checklist…"></textarea></label>`,async d=>{const t=await call<Task>('create_task',{lane_id:d.get('lane_id'),title:d.get('title'),at_top:false});await call('update_task',{task:{...t,notes:String(d.get('notes')),priority:String(d.get('priority')),due_date:d.get('due_date')||null}});notify('Work item created');},'Create work item');}
function collectionDialog(type:string,id?:string){const item=type==='label'?labels.find(x=>x.id===id):type==='module'?modules.find(x=>x.id===id):cycles.find(x=>x.id===id);dialog((id?'Edit ':'New ')+type,field('Name','name',item?.name,'text',true)+(type==='label'?field('Color','color',item&&'color' in item?color(item.color):'#315caa','color'):type==='module'?`<label>Description<textarea name="description" rows="4">${item&&'description' in item?e(item.description):''}</textarea></label>`:`<div class="form-grid">${field('Start date','start_date',item&&'start_date' in item?item.start_date:localDay(),'date',true)}${field('End date','end_date',item&&'end_date' in item?item.end_date:localDay(),'date',true)}</div>`),async d=>{const values=Object.fromEntries(d);if(item)await call('update_'+type,{[type]:{...item,...values}});else await call('create_'+type,{project_id:project!.id,...values});});}
function laneDialog(lane?:Lane){
 const backlog=lane?.status==='backlog',boardLanes=lanes.filter(l=>l.status!=='backlog');
 const currentPosition=lane?boardLanes.findIndex(l=>l.id===lane.id):0;
 const controls=backlog?'<p class="muted">Backlog stays first. Its name can be changed.</p>':`<label>Status<select aria-label="Status" name="status">${['todo','doing','done'].map(v=>`<option ${v===lane?.status?'selected':''}>${v}</option>`).join('')}</select></label>${lane?`${field('Board position (after Backlog)','position',String(currentPosition+1),'number')}<label class="checkbox"><input type="checkbox" name="delete">Delete lane and move its work items</label><label>Move items to<select aria-label="Move items to" name="move_tasks_to">${lanes.filter(l=>l.id!==lane.id).map(l=>`<option value="${e(l.id)}">${e(l.name)}</option>`).join('')}</select></label>`:''}`;
 dialog(lane?'Edit lane':'New lane',field('Lane name','name',lane?.name,'text',true)+controls,async d=>{
  const name=String(d.get('name')).trim();if(!name)throw new Error('Lane name is required.');
  if(lane){
   if(backlog){await call('rename_lane',{id:lane.id,name});return;}
   if(d.get('delete')){await call('delete_lane',{id:lane.id,move_tasks_to:d.get('move_tasks_to')});return;}
   const position=Number(d.get('position'))-1;
   if(!Number.isInteger(position)||position<0)throw new Error('Position must be a positive whole number.');
   const status=String(d.get('status'));if(!['todo','doing','done'].includes(status))throw new Error('Invalid board status.');
   if(name!==lane.name)await call('rename_lane',{id:lane.id,name});
   if(status!==lane.status)await call('set_lane_status',{id:lane.id,status});
   if(position!==currentPosition)await call('move_lane',{id:lane.id,index:position});
  }else await call('create_lane',{project_id:project!.id,name,status:d.get('status')});
 });
}

async function renderDetail(){const target=document.querySelector('#detail');if(!target||!selected)return;const persisted=selected,t={...persisted,...drafts.get(persisted.id)},p=projects.find(p=>p.id===t.project_id);target.innerHTML=`<aside class="detail-panel" aria-label="Work item details"><div class="detail-top"><span class="task-id">${e(p?.key)}-${t.number}</span>${taskAuthor(t)}<button id="close-detail" class="icon-button" aria-label="Close task details">${icon('x')}</button></div><div class="detail-tabs">${button('details-tab','Details','sliders-horizontal',!historyTab?'selected':'')}${button('history-tab','History','history',historyTab?'selected':'')}</div><div class="detail-content">${historyTab?'<div id="history-content"></div>':`<form id="task-form" ${drafts.has(t.id)?'data-dirty="true"':''}><label class="sr-only" for="task-title">Title</label><textarea id="task-title" name="title" class="detail-title" required rows="2">${e(t.title)}</textarea><div class="detail-properties"><label>Status<select aria-label="Status" name="lane_id">${lanes.map(l=>`<option value="${e(l.id)}" ${l.id===t.lane_id?'selected':''}>${e(l.name)}</option>`).join('')}</select></label><label>Priority<select aria-label="Priority" name="priority">${['none','low','medium','high','urgent'].map(v=>`<option ${v===t.priority?'selected':''}>${v}</option>`).join('')}</select></label><label>Type<select aria-label="Type" name="kind">${['task','bug','feature','improvement'].map(v=>`<option ${v===t.kind?'selected':''}>${v}</option>`).join('')}</select></label>${field('Due date','due_date',t.due_date||'','date')}<label>Module<select aria-label="Module" name="module_id">${options(modules,t.module_id)}</select></label><label>Cycle<select aria-label="Cycle" name="cycle_id">${options(cycles,t.cycle_id)}</select></label></div><div class="detail-section"><h3>Labels</h3>${labels.length?labels.map(l=>`<label class="checkbox"><input type="checkbox" name="label_ids" value="${e(l.id)}" ${t.label_ids.includes(l.id)?'checked':''}><span class="label-dot" style="background:${color(l.color)}"></span>${e(l.name)}</label>`).join(''):'<p class="muted">Create labels from the project sidebar.</p>'}</div><div id="local-files"></div><label>Notes<textarea name="notes" rows="8" placeholder="Add context, a checklist, or next steps…">${e(t.notes)}</textarea></label><div class="detail-save"><span class="muted">Select Save to keep your changes.</span><button type="submit" class="primary">Save changes</button></div></form><section class="wf-editor"></section><div class="detail-footer">${button('complete-task','Mark complete','circle-check')}${button('archive-task','Archive','archive')}${button('pin-task',pins.some(p=>p.item_id===t.id)?'Unpin':'Pin',pins.some(p=>p.item_id===t.id)?'pin-off':'pin')}</div>`}</div></aside>`;
 const wf=target.querySelector<HTMLElement>('.wf-editor');
 if(wf&&workspace&&p)mountEditor(wf,tasks,workspace,p.key,t,settings.displayName,true,async op=>{
   if(busy)throw new Error('Wait for the current action to finish.');
   busy=true;
   try{
     await call('workspace_workflow',{project_id:p.id,op});
     await reload();
     notify('Workflow saved');
   }finally{busy=false;}
 },id=>void safely(async()=>{
   selected=tasks.find(o=>o.id===id);await renderDetail();
 }),()=>drafts.has(t.id));
 const files=target.querySelector<HTMLElement>('#local-files');
 if(files) offlineAttachments(files,t.project_id,t.id);
 target.querySelector<HTMLButtonElement>('#close-detail')!.onclick=()=>{selected=undefined;target.innerHTML='';};
 target.querySelectorAll<HTMLElement>('[data-action]').forEach(b=>b.onclick=()=>void safely(async()=>{const a=b.dataset.action;if(a==='details-tab'||a==='history-tab'){historyTab=a==='history-tab';await renderDetail();}else if(a==='archive-task'){await call('archive_task',{id:t.id});drafts.delete(t.id);selected=undefined;await reload();notify('Work item archived');}else if(a==='pin-task'){await call(pins.some(p=>p.item_id===t.id)?'unpin_item':'pin_item',{kind:'task',item_id:t.id});await reload();}else if(a==='complete-task'){const completed=await call<Task>('set_task_status',{id:t.id,status:'done'});const draft=drafts.get(t.id);if(draft)drafts.set(t.id,{...draft,lane_id:completed.lane_id,status:completed.status});await reload();notify('Marked complete');}}));
 const form=target.querySelector<HTMLFormElement>('#task-form');if(form)form.oninput=()=>{form.dataset.dirty='true';const d=new FormData(form);drafts.set(t.id,{...t,title:String(d.get('title')),notes:String(d.get('notes')),lane_id:String(d.get('lane_id')),priority:String(d.get('priority')),kind:String(d.get('kind')),due_date:String(d.get('due_date'))||null,module_id:String(d.get('module_id'))||null,cycle_id:String(d.get('cycle_id'))||null,label_ids:d.getAll('label_ids').map(String)});};if(form)form.onsubmit=ev=>{ev.preventDefault();void safely(async()=>{const d=new FormData(form),lane=lanes.find(l=>l.id===d.get('lane_id'))!;await call('update_task',{task:{...t,title:String(d.get('title')),notes:String(d.get('notes')),lane_id:lane.id,status:lane.status,priority:String(d.get('priority')),kind:String(d.get('kind')),due_date:d.get('due_date')||null,module_id:d.get('module_id')||null,cycle_id:d.get('cycle_id')||null,label_ids:d.getAll('label_ids')}});await call('set_task_labels',{task_id:t.id,label_ids:d.getAll('label_ids')});if(lane.id!==persisted.lane_id)await call('move_task',{id:t.id,lane_id:lane.id,index:0});drafts.delete(t.id);delete form.dataset.dirty;await reload();notify('Changes saved');});};
 if(historyTab){const history=await call<Change[]>('task_history',{task_id:t.id}),h=target.querySelector('#history-content');if(h)h.innerHTML=historyHtml(history);}
 createIcons({icons});
}
function searchDialog(){focusBeforeDialog=document.activeElement as HTMLElement;overlay.innerHTML=`<div class="scrim"><section class="dialog search-dialog" role="dialog" aria-modal="true" aria-label="Search workspace"><div class="search-heading">${icon('search')}<input id="global-query" placeholder="Search titles, IDs, notes, labels…" aria-label="Search workspace"><button id="search-close" class="icon-button" aria-label="Close search">${icon('x')}</button></div><div id="search-results"><div class="quiet-state">Search across all your project spaces.</div></div><div class="search-hint"><kbd>Esc</kbd> to close · All words must match</div></section></div>`;overlay.querySelector<HTMLButtonElement>('#search-close')!.onclick=closeDialog;const input=overlay.querySelector<HTMLInputElement>('#global-query')!;let timer:ReturnType<typeof setTimeout>;input.oninput=()=>{clearTimeout(timer);timer=setTimeout(()=>void(async()=>{try{const q=input.value;if(!q.trim())return;const result=await call<{tasks:Task[]}>('search',{query:q,limit:30});if(input.value!==q)return;result.tasks=result.tasks.filter(t=>t.project_id!==joined?.hostedId);const el=overlay.querySelector('#search-results');if(!el)return;el.innerHTML=result.tasks.length?result.tasks.map(t=>`<button class="search-result" data-found="${e(t.id)}">${icon('square-check')}<span><strong>${e(t.title)}</strong><small>${e(projects.find(p=>p.id===t.project_id)?.key)}-${t.number} · ${e(t.status)}</small></span>${icon('arrow-up-right')}</button>`).join(''):'<div class="quiet-state">No matching work items.</div>';el.querySelectorAll<HTMLElement>('[data-found]').forEach(b=>b.onclick=()=>void safely(async()=>{selected=allTasks.find(t=>t.id===b.dataset.found);project=projects.find(p=>p.id===selected?.project_id);page='work';closeDialog();await reload();}));createIcons({icons});}catch(err){notify(String(err),true);}})(),180);};trapDialog();createIcons({icons});input.focus();}
async function exportData(single=false){const path=await save({defaultPath:`p-manage-${single?project!.key:'workspace'}-${localDay()}.json`,filters:[{name:'JSON workspace',extensions:['json']}]});if(!path)return;const data=await call<string>(single?'export_project_json':'export_json',single?{project_id:project!.id}:{});await writeTextFile(path,data);notify('JSON export saved');}
async function importData(){if(joined?.hostedId){notify('End sharing before importing a workspace.');return;}const path=await open({multiple:false,filters:[{name:'p-manage JSON',extensions:['json']}]});if(!path)return;const data=await readTextFile(path);JSON.parse(data);dialog('Import workspace',`<p>A backup of your current workspace is saved before importing.</p><label>Import mode<select aria-label="Import mode" name="mode"><option value="merge">Merge with current workspace</option><option value="replace">Replace entire workspace</option></select></label><p class="muted">Replace permanently removes saved chats and shared files. JSON exports and backups exclude them.</p>`,async d=>{if(d.get('mode')==='replace'&&!await confirm('Replace all current projects and tasks and permanently remove their saved chats and shared files?',{title:'Replace workspace',kind:'warning'}))throw new Error('Import cancelled.');const result=await call<{projects:number;tasks:number}>('import_json',{json:data,mode:d.get('mode')});drafts.clear();localPanels.clear();project=undefined;selected=undefined;page='home';notify(`Imported ${result.projects} projects and ${result.tasks} tasks`);},'Import');}
function deleteButton(p:Project){
 return `<button type="button" class="delete-project" data-delete-project="${e(p.id)}" aria-label="Delete project ${e(p.name)}">${icon('trash-2')}Delete project</button>`;
}
function bindDeletion(items:Project[]){
 overlay.querySelectorAll<HTMLButtonElement>('[data-delete-project]').forEach(b=>{
   b.onclick=()=>void safely(async()=>{
     const p=items.find(item=>item.id===b.dataset.deleteProject);
     if(!p) return;
     const deleted=await invoke<boolean>('delete_project',{projectId:p.id});
     if(!deleted) return;
     closeDialog();
     for(const [id,task] of drafts) if(task.project_id===p.id) drafts.delete(id);
     localPanels.delete(p.id);
     if(selected?.project_id===p.id) selected=undefined;
     if(project?.id===p.id){
       page='home';project=undefined;workspace=undefined;
       tasks=[];labels=[];modules=[];cycles=[];lanes=[];pins=[];query='';filter='';
     }
     await reload();
     notify('Project deleted');
   });
 });
}
async function manageProjects(){const archived=(await call<Project[]>('projects',{include_archived:true})).filter(p=>p.archived);dialog('Archived projects',archived.length?archived.map(p=>`<div class="archived-row"><label class="checkbox"><input name="restore" type="checkbox" value="${e(p.id)}">${e(p.name)}</label>${deleteButton(p)}</div>`).join(''):'<p>No archived projects.</p>',async d=>{for(const id of d.getAll('restore'))await call('set_project_archived',{id,archived:false});},'Restore selected');bindDeletion(archived);}
document.addEventListener('keydown',ev=>{if(document.querySelector('#together:modal'))return;
 if(page==='shared'&&!overlay.innerHTML){
   if(ev.ctrlKey&&ev.key.toLowerCase()==='k'){ev.preventDefault();joined?.navigate('work');joined?.root.querySelector<HTMLInputElement>('#tg-search')?.focus();}
   if(ev.ctrlKey&&ev.key.toLowerCase()==='n'){ev.preventDefault();joined?.navigate('work');joined?.root.querySelector<HTMLButtonElement>('[data-do=new]')?.click();}
   return;
 }const target=ev.target as HTMLElement,typing=['INPUT','TEXTAREA','SELECT'].includes(target.tagName);if(ev.ctrlKey&&ev.key.toLowerCase()==='k'){ev.preventDefault();searchDialog();}else if(ev.key==='Escape'){if(overlay.innerHTML)closeDialog();else{selected=undefined;const detail=document.querySelector('#detail');if(detail)detail.innerHTML='';}}else if(ev.ctrlKey&&ev.key==='0'){ev.preventDefault();page='home';project=undefined;selected=undefined;void safely(reload);}else if(ev.ctrlKey&&ev.shiftKey&&ev.key.toLowerCase()==='e'){ev.preventDefault();void safely(()=>exportData());}else if(ev.ctrlKey&&ev.key.toLowerCase()==='n'&&!typing&&!overlay.innerHTML){ev.preventDefault();if(project)newTask();else projectDialog();}});
window.addEventListener('unhandledrejection',ev=>{notify(String(ev.reason),true);ev.preventDefault();});
async function start(){
 busy=true;
 try{
   // A WebView refresh keeps the native session alive. Restore it before reading local data.
   const current=isTauri()?await invoke<import('./together').TogetherState>('together',{request:{action:'status'}}):undefined;
   if(current&&current.mode!=='idle'){
     await openTogether(current);
     return;
   }
   await reload();
 }catch(err){await render();notify(String(err),true);}
 finally{busy=false;showOffline();}
}
void start();
// The upstream CLI/MCP may share this database. Refresh only when the external SQLite version changes.
let externalVersion:number|undefined;
setInterval(()=>{if(!isTauri()||busy||page==='shared'||overlay.innerHTML||document.querySelector('.wf-enroll :focus,.wf-editor :focus,.wf-editor[data-changed],.wf-filter :focus,.space-members :focus, .space-members[aria-busy=true], #task-form[data-dirty=true], #task-form :focus, .ws-composer :focus'))return;void safely(async()=>{const version=await call<number>('data_version');if(externalVersion!==undefined&&version!==externalVersion)await reload();externalVersion=version;});},2000);
