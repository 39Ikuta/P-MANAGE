import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { confirm } from '@tauri-apps/plugin-dialog';
import { escapeHtml as e, matchesTask } from './domain.mjs';
import type { Project, Task, Lane, Label, Module, Cycle } from './types';
import { mountPeople, spaceSummary, type PeopleOp } from './people';
import { mountWorkspace, type Workspace, type NoteOp } from './workspace';
import './together.css';
import { mountChat, type ChatFeed, type ChatReply } from './chat';
import { dashboard } from './dashboard';
import { gantt } from './gantt';
import { badges, visibleWork, mountFilters, workflowSummary, mountEditor, type WorkflowOp } from './workflow';
import { pageTitle, type ProjectPage } from './project-pages';

type Room = { alias: string; invite: string; code: string };
type Snapshot = Workspace & {
  project: Pick<Project,'id'|'name'|'key'>;
  lanes: Lane[]; tasks: Task[]; labels: Label[]; modules: Module[]; cycles: Cycle[];
};
type Adapter={address:string; token:string; label:string; public:boolean; ssid?:string|null};
type State = {
  mode:'idle'|'hosting'|'joining'|'guest'|'reconnecting';
  name?:string; peer?:string; peerOnline?:boolean; pending?:string; alias?:string; closed?:boolean;
  invite?:string; code?:string; notice?:string; activity?:string; editing?:string;
  chat?:ChatFeed; snapshot?:Snapshot; seq?:number; archived?:Task[]; networks?:string[]; adapters?:Adapter[]; rooms?:Room[];
};
type Request = Record<string, unknown>;
export type TogetherState=State;
export type JoinedProject={root:HTMLDialogElement; name:string; host:string; hostedId?:string; readonly count:number; readonly peopleCount:number; readonly page:ProjectPage; navigate:(page:ProjectPage)=>void; ended:Promise<string>};
const request = (request:Request)=>invoke<State>('together',{request});
const btn = (action:string,label:string,cls='') =>
  `<button type="button" data-do="${action}" class="${cls}">${label}</button>`;
const option = (id:string,name:string,current?:string|null) =>
  `<option value="${e(id)}"${id===current?' selected':''}>${e(name)}</option>`;
const displayCode = (code?:string)=>e(code?.replace(/\s+/g,'').match(/.{1,4}/g)?.join(' '));
const credentials = (host:boolean)=>`
  <label>Your name for this session<input name="name" required maxlength="32" autocomplete="off" placeholder="Enter your name" aria-describedby="tg-name-tip"></label>
  <p id="tg-name-tip">Shown to your coworker and saved with your changes.</p>
  <label for="session-password">Session password</label>
  <div class="tg-row tg-password">
    <input id="session-password" name="password" type="password" minlength="12" maxlength="128" required autocomplete="new-password">
    ${btn('reveal','Show')}${host?btn('generate','Generate'):''}
  </div>`;

export function launchTogether(
  projects:Project[], localTasks:Task[], selected:string|undefined, drafts:Map<string,Task>,
  navigationChanged:()=>void, initial?:State
):Promise<string|JoinedProject>{
  const root=document.createElement('dialog');
  root.id='together';
  root.className='dialog';
  root.setAttribute('aria-label','p-manage Together');
  document.body.append(root);
  const el=<T extends HTMLElement=HTMLElement>(selector:string)=>root.querySelector<T>(selector)!;
  let resolve:(result:string|JoinedProject)=>void;
  const done=new Promise<string|JoinedProject>(accept=>resolve=accept);
  let endSession:((notice:string)=>void)|undefined;
  let state:State={mode:'idle'}, data:Snapshot|undefined, archived:Task[]=[];
  let panel: ReturnType<typeof mountWorkspace>|undefined;
  let chat: ReturnType<typeof mountChat>|undefined, feed:ChatFeed|undefined;
  let polling=false, busy=false, saving=false, dirty=false, attempt=0, lastPresence=0;
  let base:Task|undefined, drag:Task|undefined, rooms:Room[]=[], chosen:Room|undefined;
  let layout:'board'|'list'='board', query='', priority='', scope='';
  let section:ProjectPage='work';
  let unlisten:(()=>void)|undefined;
  let timer:ReturnType<typeof setInterval>|undefined;
  const host=()=>state.mode==='hosting';
  const paused=()=>state.mode==='reconnecting';
  const editor=()=>el<HTMLDialogElement>('#tg-edit');
  const canLeave=()=>confirm(saving?'A save is pending. Leave and check the board before trying again?':
      dirty||panel?.dirty()||chat?.dirty()?'Discard unsaved changes and leave?':host()?'End sharing for both people?':'Leave this session?',
      {title:'p-manage Together',kind:'warning'});

  let refresh:ReturnType<typeof setInterval>|undefined;
  let adapters:Adapter[]=[], scanId=0;
  let routeId=0, routePending=false;
  let routeTimer:ReturnType<typeof setTimeout>|undefined;
  function resetRoute(){
    routeId++;
    clearTimeout(routeTimer);
    routePending=false;
    const hint=el('#tg-route');
    if(hint) hint.textContent='';
  }
  function stopScanning(){
    clearInterval(refresh);
    resetRoute();
    scanId++;
  }
  function finish(note=''){
    stopScanning();
    clearInterval(timer);
    unlisten?.();
    chat?.dispose();feed=undefined;
    editor()?.close();
    root.close();
    root.remove();
    if(endSession) endSession(note);else resolve(note);
  }
  function report(message:string){
    const target=el(editor()?.open?'#tg-edit-alert':'#tg-alert');
    if(target) target.textContent=message;
  }
  function setup(title:string,html:string,back='home'){
    stopScanning();
    root.innerHTML=`<div class="eyebrow">P-MANAGE TOGETHER</div>
      <div class="dialog-heading"><h2>${title}</h2>${btn(back,back==='close'?'Close':'Back')}</div>
      ${html}<div id="tg-alert" role="alert"></div>`;
    const display = el<HTMLInputElement>('input[name=name]');
    (display || el('button'))?.focus();
  }
  function home(){
    setup('Collaborate',`<p>Work together on one project with a coworker over Wi-Fi or Ethernet.</p>
      <button data-do="host-form" class="tg-choice primary"><strong>Start session</strong><span>Share a project from this computer →</span></button>
      <button data-do="join-form" class="tg-choice"><strong>Join nearby</strong><span>Find a session or paste an invite →</span></button>`,'close');
  }
  function selection(){
    const token=adapters[el<HTMLSelectElement>('[name=address]').selectedIndex]?.token;
    return {network:token,trust:el<HTMLInputElement>('[name=trust]')?.checked===true};
  }
  function mayConnect(){
    const trust=el<HTMLInputElement>('[name=trust]');
    return !!selection().network && (!trust||trust.checked);
  }
  function networkControl(initial:Adapter[]){
    const container=el('#tg-network');
    let checking=false;
    const invite=el<HTMLInputElement>('#tg-join [name=invite]');
    const submit=el<HTMLButtonElement>('form [type=submit]');
    let selectRoute:(index:number,value:string)=>void;
    function render(list:Adapter[]){
      const prior=container.querySelector('select')?selection():undefined;
      adapters=list;
      const active=list.find(n=>n.token===prior?.network)??list.find(n=>!n.public)??list[0];
      const names=list.map(n=>n.ssid||n.label);
      container.innerHTML=`<label>Connection<select name="address" required>
        ${list.map((n,i)=>{
          const name=names[i];
          const label=names.indexOf(name)===names.lastIndexOf(name)?name:name+' · '+(i+1);
          return option(n.address,label,active?.address);
        }).join('')}
        </select></label><div class="tg-connection-info"></div><div id="tg-trust"></div>`;
      const select=el<HTMLSelectElement>('[name=address]');
      function changed(sameConnection=false,keepInvite=''){
        const network=list[select.selectedIndex];
        const summary=el('.tg-connection-info');
        summary.innerHTML=network?`<span class="tg-connected">Connected</span>
          <details><summary>Connection details</summary>
            <dl><dt>Adapter</dt><dd>${e(network.label)}</dd>
            <dt>Local IP address</dt><dd>${e(network.address)}</dd>
            <dt>Windows profile</dt><dd>${network.public?'Public':'Private'}</dd></dl>
          </details>`:'';
        if(!sameConnection){
          el<HTMLInputElement>('[name=password]').value='';
          if(invite){
            chooseRoom();
            invite.value=keepInvite;
          }
        }
        el('#tg-trust').innerHTML=!network?'Connect to Wi-Fi or Ethernet. Checking again automatically…':
          network.public?`<label class="checkbox"><input name="trust" type="checkbox" required ${sameConnection&&prior?.trust?'checked':''}>
            I trust this network for this session.</label><p>Windows marks this connection Public. Check that you’re on a trusted home or office network before sharing.</p>`:'';
        const trust=el<HTMLInputElement>('[name=trust]');
        if(trust) trust.onchange=sync;
        sync();
      }
      function sync(){
        scanId++;
        const allowed=mayConnect();
        submit.disabled=routePending||!allowed||(!projects.length&&!!el('#tg-host'));
        if(el('#tg-join')){
          if(chosen&&!allowed) chooseRoom();
          if(allowed&&!routePending&&invite.value.startsWith('pmt3|')) el('#tg-route').textContent='Connection selected for this private invite.';
          rooms=[];
          el('#tg-rooms').textContent='';
          el<HTMLButtonElement>('[data-do=scan]').disabled=!allowed;
          if(allowed&&!chosen&&!invite.value.trim().startsWith('pmt3|')) void discover();
        }
      }
      select.onchange=()=>changed();
      selectRoute=(index,value)=>{
        if(select.selectedIndex===index) return;
        select.selectedIndex=index;
        changed(false,value);
      };
      if(invite) invite.oninput=()=>{
        resetRoute();
        const value=invite.value.trim();
        const password=el<HTMLInputElement>('[name=password]');
        password.value='';
        password.type='password';
        el('[data-do=reveal]').textContent='Show';
        report('');
        routePending=value.startsWith('pmt3|');
        submit.disabled=routePending||!mayConnect();
        if(!routePending) return;
        const id=routeId;
        const hint=el('#tg-route');
        hint.textContent='Checking the local connection…';
        routeTimer=setTimeout(async()=>{
          try{
            const result=await invoke<{network:string;routed:boolean}>('together',{request:{action:'route',invite:value}});
            if(id!==routeId||!invite.isConnected) return;
            const index=adapters.findIndex(a=>a.token===result.network);
            if(index<0) throw new Error('Connection unavailable. Check your network and paste the invite again.');
            selectRoute(index,value);
            routePending=false;
            hint.textContent=!mayConnect()?'Connection changed. Confirm you trust this network before joining.':
              result.routed?'Connection selected for this private invite.':'Local connection selected.';
          }catch(error){
            if(id!==routeId||!invite.isConnected) return;
            hint.textContent=String(error);
          }
          submit.disabled=routePending||!mayConnect();
        },180);
      };
      changed(!!active&&active.token===prior?.network);
    }
    render(initial);
    refresh=setInterval(async()=>{
      if(checking||busy||!container.isConnected) return;
      checking=true;
      try{
        const next=(await request({action:'networks'})).adapters??[];
        if(!container.isConnected||busy) return;
        if(JSON.stringify(next)!==JSON.stringify(adapters)) render(next);
        else if(invite&&!invite.value&&!chosen&&mayConnect()&&!el<HTMLButtonElement>('[data-do=scan]').disabled) void discover();
      }catch{
        if(container.isConnected&&!busy) render([]);
      }finally{checking=false;}
    },5000);
  }
  function hostForm(networks:Adapter[]){
    setup('Start session',`<form id="tg-host" autocomplete="off">
      <label>Project<select required name="project_id"><option value="">Choose a project</option>
        ${projects.map(p=>option(p.id,p.name,selected??(projects.length===1?projects[0].id:undefined))).join('')}</select></label>
      <p id="tg-preview" aria-live="polite"></p>
      <div id="tg-network"></div>
      ${credentials(true)}
      <p>Use a unique password of at least 12 characters. Give it privately to one coworker. You approve each request. Guests keep synced messages and files on their computer after access ends.</p>
      <button type="submit" class="primary" ${networks.length&&projects.length?'':'disabled'}>Start sharing</button>
    </form>`);
    const field=el<HTMLSelectElement>('[name=project_id]');
    function preview(){
      const p=projects.find(p=>p.id===field.value);
      el('#tg-preview').textContent=p?`${p.name} · ${localTasks.filter(t=>t.project_id===p.id).length} active tasks. Your guest can edit active tasks and workspace notes, and see names and recent activity. Other projects, archived tasks and detailed task history stay private.`:'';
    }
    field.onchange=preview;
    preview();
    networkControl(networks);
    if(!projects.length) report('Create a local project first.');
  }
  function joinForm(networks:Adapter[]){
    chosen=undefined;
    setup('Join nearby',`<div class="tg-row"><strong>Nearby sessions</strong>${btn('scan','Refresh')}</div>
      <form id="tg-join" autocomplete="off">
        <div id="tg-network"></div>
        <div id="tg-rooms" aria-live="polite"></div>
        <label id="tg-invite-field">Private invite
          <input name="invite" type="password" autocomplete="new-password" required placeholder="Paste invite" maxlength="2048" aria-describedby="tg-route">
          <span>Different subnets? Paste a private invite from the host.</span>
        </label>
        <div id="tg-route" role="status"></div>
        <div id="tg-check"></div>
        <p>Chat and files will be saved on this PC for offline access.</p>
        ${credentials(false)}
        <button type="submit" class="primary">Request to join</button>
      </form>`);
    networkControl(networks);
  }
  async function discover(){
    if(!mayConnect()) return;
    const id=++scanId;
    const list=el('#tg-rooms');
    const scan=el<HTMLButtonElement>('[data-do=scan]');
    scan.disabled=true;
    if(!rooms.length) list.textContent='Looking on this network…';
    try{
      const response=await request({action:'discover',...selection()});
      if(id!==scanId||!list.isConnected) return;
      rooms=response.rooms??[];
      list.innerHTML=rooms.map((room,i)=>btn('room-'+i,e(room.alias)+' →')).join('')||
        'No sessions found yet. Checking automatically. You can also paste a trusted invite.';
    } catch(err){if(id===scanId) list.textContent=String(err);}
    finally{if(id===scanId) scan.disabled=false;}
  }
  function chooseRoom(room?:Room){
    resetRoute();
    chosen=room;
    el<HTMLButtonElement>('#tg-join [type=submit]').disabled=!mayConnect();
    const input=el<HTMLInputElement>('[name=invite]');
    input.readOnly=!!room;
    el('#tg-invite-field').style.display=room?'none':'';
    input.value=room?.invite??'';
    const password=el<HTMLInputElement>('[name=password]');
    password.value='';
    password.disabled=!!room;
    el('#tg-check').innerHTML=room?`<div class="tg-row"><strong>${e(room.alias)}</strong>
      <code>${displayCode(room.code)}</code>${btn('manual','Use invite')}</div>
      <label class="checkbox"><input type="checkbox" required name="verified">I checked this code on the host’s screen and it matches.</label>`:'';
    if(room) el<HTMLInputElement>('[name=verified]').onchange=ev=>{
      password.disabled=!(ev.target as HTMLInputElement).checked;
    };
  }

  function workspace(){
    stopScanning();
    adapters=[];
    rooms=[];
    chosen=undefined;
    root.close();
    root.className='tg-embedded';
    const search=`<input aria-label="Search this project" placeholder="Filter work items…" id="tg-search" type="search">
      <select aria-label="Filter priority" id="tg-priority"><option value="">All priorities</option>
      ${['urgent','high','medium','low','none'].map(p=>option(p,p)).join('')}</select>`;
    const views=btn('board','Board')+btn('list','List');
    root.innerHTML=`<header class="tg-header">
        <span id="tg-roster" role="status" aria-live="polite" aria-atomic="true"></span><button id="tg-chat-toggle" type="button">Chat</button><span id="tg-member-action"></span>${btn('end',host()?'End session':'Leave')}
      </header>
      <div class="tg-page">
        <div id="tg-session-panel"></div>
        <section id="tg-chat" aria-label="Session chat and files" hidden></section>
        <div role="status" id="tg-live"></div>
        <div role="alert" id="tg-alert"></div>
        <header class="page-header"><div><div class="eyebrow">${e(data!.project.key)} / SHARED PROJECT</div>
          <h1>Work items</h1><p>${host()?'You’re hosting. Only this project is shared.':`Changes are saved on ${e(state.peer)}’s computer.`}</p></div>
          ${btn('new','+ New work item','primary')}</header>
        <div id="tg-workspace"></div>
        <div class="toolbar"><div class="segmented">${views}${host()?btn('archive','Archive'):''}</div><div class="toolbar-spacer"></div>${search}</div>
        <div class="wf-filter"></div><section id="tg-board" aria-label="Shared tasks"></section>
        ${host()?'<details class="tg-options"><summary>Project settings</summary>'+btn('delete-project','Delete project space…')+'</details>':''}
      </div>
      <dialog class="dialog" id="tg-edit" aria-label="Shared task"></dialog>`;
    panel=mountWorkspace(el('#tg-workspace'),data!,saveWorkspaceOp,id=>{
      const t=data?.tasks.find(o=>o.id===id)
      if(t)edit(t);else report('This item is no longer active.')
    });
    drawFilters();
    chat=mountChat(el('#tg-chat'),el<HTMLButtonElement>('#tg-chat-toggle'),async op=>{
      const reply=await invoke<ChatReply|null>('together',{request:{action:'chat',op}});
      return reply??{};
    },host());
    el<HTMLInputElement>('#tg-search').oninput=ev=>{query=(ev.target as HTMLInputElement).value;drawFilters();drawBoard();};
    el<HTMLSelectElement>('#tg-priority').onchange=ev=>{priority=(ev.target as HTMLSelectElement).value;drawFilters();drawBoard();};
    const ended=new Promise<string>(accept=>endSession=accept);
    resolve({root,name:data!.project.name,host:state.peer||'the host',hostedId:host()?data!.project.id:undefined,ended,
      get count(){return data!.tasks.length;},get peopleCount(){return data!.people?.length??0;},
      get page(){return section;},navigate});
    editor().oncancel=ev=>{ev.preventDefault();void cancelEditor();};
  }
  function drawFilters(){
    if(!data)return;
    const node=el('.wf-filter')
    mountFilters(node,(host()?'local:':'guest:')+data.project.id,()=>({query,priority,scope}),f=>{
      query=f.query;priority=f.priority;scope=f.scope;
      el<HTMLInputElement>('#tg-search').value=query;
      el<HTMLSelectElement>('#tg-priority').value=priority;
      drawFilters();drawBoard();
    })
  }
  function participants(){
    const current=state;
    root.dataset.returnLabel=current.pending?`${current.pending} wants to join`:host()?'Hosting · Return to project':'Shared project';
    const label=document.querySelector('#app [data-action=together] span');
    if(label) label.textContent=root.dataset.returnLabel;
    const person=(name:string,role:string,online:boolean)=>`<span class="tg-person" data-online="${online}"><b aria-hidden="true">${e(Array.from(name)[0]?.toUpperCase())}</b><span>${e(name)} · ${role}${online?'':' · Reconnecting'}</span></span>`;
    const both=!!current.peer;
    const roster=el('#tg-roster');
    const online=both && current.peerOnline===true && !paused();
    roster.innerHTML=`<strong>${paused()?'Connection lost':'Online now · '+(online?'2':'1')+'/2'+(current.closed?' · Closed':'')}</strong>
      ${person(current.name??'You',host()?'Host (you)':'Guest (you)',!paused())}
      ${both?person(current.peer!,host()?'Guest':'Host',online):''}`;
    el('#tg-member-action').innerHTML=host()&&both?btn('remove','Remove guest'):'';
    el('#tg-session-panel').innerHTML=host()?
      (current.pending?`<div class="tg-row tg-invite"><strong>${e(current.pending)} wants to join</strong>
        <span>Check their identity. Their offline chat and file copies remain after removal.</span>${btn('decline','Decline')}${btn('approve','Allow','primary')}</div>`:
       both||current.closed?'':`<div class="tg-row tg-invite"><strong>${e(current.alias)}</strong>
        <span>Compare code</span><code>${displayCode(current.code)}</code>${btn('copy-invite','Copy invite')}
        <span>Send the invite privately. Share the password separately.</span></div>`):'';
  }
  function status(){
    if(data) panel?.update(data,paused()||saving||busy);
    const message=paused()?'Reconnecting · edits paused. Unsent drafts will be lost if the session expires.':
      saving?'Saving…':state.notice||state.activity||'';
    for(const node of root.querySelectorAll('#tg-live, #tg-edit-status')){
      if(node.textContent!==message) node.textContent=message;
    }
    for(const b of root.querySelectorAll<HTMLButtonElement>('.space-members button,[data-do=new],[data-do=delete-project],[data-add],[data-restore],#tg-edit [type=submit], [data-do=archive-card]')){
      b.disabled=paused()||saving||b.hasAttribute('data-conflict');
    }
  }
  function creatorsName(t:Task){return data?.creators?.[t.id]||'Unknown';}
  function navigate(next:ProjectPage){
    if(!data||editor()?.open||section===next) return;
    section=next;
    drawBoard();
    window.scrollTo(0,0);
  }
  type Collection='labels'|'modules';
  let groupDraft:{collection:Collection;item?:Label|Module}|undefined;
  const swatch=(value:string)=>/^#[\da-f]{6}$/i.test(value)?value:
    ({blue:'#315caa',indigo:'#5369ac',teal:'#24847b',green:'#458457',orange:'#bd7c36',pink:'#b56888',purple:'#8564a6',red:'#b85151'} as Record<string,string>)[value]||'#315caa';
  function groupDialog(collection:Collection,item?:Label|Module){
    if(saving||editor().open||paused())return;
    const tag=collection==='labels';
    groupDraft={collection,item};
    editor().innerHTML=`<div class="dialog-heading"><h2>${item?'Edit':'New'} ${tag?'label':'module'}</h2>${btn('cancel','Close')}</div>
      <div id="tg-edit-alert" role="alert"></div>
      <form id="tg-group-form"><label>Name<input name="name" autofocus required maxlength="80" value="${e(item?.name)}" placeholder="${tag?'Needs review':'Reporting'}"></label>
      ${tag?`<label>Label color<input type="color" name="color" value="${swatch((item as Label)?.color||'blue')}"></label>`:''}
      <div class="dialog-actions"><button type="submit" class="primary">${item?'Save changes':'Create '+(tag?'label':'module')}</button></div></form>`;
    editor().showModal();
    el('#tg-group-form').oninput=()=>{dirty=true;};
  }
  function summaryPage(snapshot:Snapshot){
    const {tasks,lanes,modules,project}=snapshot;
    if(section==='overview') return spaceSummary(snapshot)+workflowSummary(tasks,snapshot,project.key)+dashboard(tasks,modules,lanes,project.key);
    if(section==='archive') return '<div class="quiet-state">Only the host can view and restore archived work items.</div>';
    if(section==='work'||section==='people') return '';
    const tag=section==='labels', cycle=section==='cycles', noun=tag?'label':'module';
    const top=cycle?gantt(tasks,snapshot.cycles,project.key,snapshot):
      `<div class="tg-row tg-group-head"><p>${tag?'Tag work across modules. Each item can have several labels, such as Blocked or Needs review.':'Group work by feature or deliverable. Each item belongs to one module, such as Reporting.'}</p>
        <button type="button" class="primary" data-group-new>+ New ${noun}</button></div>`;
    const groups:(Label|Module|Cycle|undefined)[]=[...snapshot[section]];
    if(!cycle) groups.push(undefined);
    return top+`<div class="collection-list">${groups.map(item=>{
      const related=tasks.filter(t=>tag?(item?t.label_ids.includes(item.id):!t.label_ids.length):
        cycle?t.cycle_id===item?.id:(t.module_id??undefined)===item?.id);
      const dates=item&&'start_date' in item?`<p>${e(item.start_date)} → ${e(item.end_date)}</p>`:'';
      const title=item?.name??(tag?'No labels':'No module');
      const id=e(item?.id??'');
      return `<details class="tg-group" data-group="${id}">
        <summary class="collection-row">${item&&'color' in item?`<span class="label-dot" style="background:${swatch(item.color)}"></span>`:''}
        <div><h3>${e(title)}</h3>${dates}</div>
        <span class="muted">${related.filter(t=>t.status==='done').length}/${related.length} completed</span></summary>
        ${!cycle&&item?`<div class="tg-row tg-group-actions">
          <button data-group-add="${id}">+ New work item</button><button data-group-edit="${id}">Edit ${noun}</button>
          ${host()?`<button data-group-delete="${id}" class="danger">Remove ${noun}</button>`:''}</div>`:''}
        ${related.map(t=>`<button class="tg-related" data-card="${e(t.id)}"><span class="task-id">${e(project.key)}-${t.number}</span>
          <strong>${e(t.title)}</strong><span class="muted">${e(lanes.find(l=>l.id===t.lane_id)?.name)}</span></button>`).join('')||'<p class="quiet-state">No work items assigned.</p>'}
      </details>`;
    }).join('')}</div>`;
  }
  function drawBoard(){
    if(!data) return;
    const {project,labels,modules,lanes}=data;
    const target=el('#tg-board');
    const work=section==='work', archive=section==='archive'&&host();
    const title=pageTitle(section);
    el('.page-header h1').textContent=title;
    target.setAttribute('aria-label','Shared '+title.toLowerCase());
    el('[data-do=new]').hidden=!work;
    el('.toolbar').hidden=!work&&!archive;
    el('.wf-filter').hidden=!work;
    el('#tg-workspace').hidden=!work&&section!=='overview';
    navigationChanged();
    if(section==='people'){
      target.className='people-view';
      mountPeople(target,data.people??[],host()?saveWorkspaceOp:undefined);
      status();
      return;
    }
    if(!work&&!archive){
      const expanded=new Set([...target.querySelectorAll<HTMLElement>('details[open]')].map(d=>d.dataset.group));
      target.className='tg-summary';
      target.innerHTML=summaryPage(data);
      for(const group of target.querySelectorAll<HTMLDetailsElement>('details')){
        group.open=expanded.has(group.dataset.group);
      }
      status();
      return;
    }
    const view=archive?'archive':layout;
    const visible=visibleWork(archive?archived:data.tasks,data,project.key,state.name??'',{query,priority,scope:archive?'':scope},labels,modules);
    const card=(t:Task)=>{
      const key=`${e(project.key)}-${t.number}`;
      if(view==='archive') return `<div class="tg-row surface"><span>${key}</span><strong>${e(t.title)}</strong><button data-restore="${e(t.id)}">Restore</button></div>`;
      const lane=lanes.find(l=>l.id===t.lane_id);
      return `<button class="task-card" draggable="true" data-card="${e(t.id)}">
        <span class="task-id">${key}${view==='list'?' · '+e(lane?.name):''}</span>
        <span class="tg-identity"><strong>${e(t.title)}</strong><span class="task-author">Created by ${e(creatorsName(t))}</span>${badges(data!.tasks,data!,t)}</span>
        <span class="tg-tags">${t.module_id?`<span>${e(modules.find(m=>m.id===t.module_id)?.name)}</span>`:''}${labels.filter(l=>t.label_ids.includes(l.id)).map(l=>`<span style="border-left:3px solid ${swatch(l.color)}">${e(l.name)}</span>`).join('')}</span>
        <span class="tg-meta">${e(t.priority)}${t.due_date?' · '+e(t.due_date):''}</span>
        ${state.editing===t.id?`<span class="tg-typing">${e(state.peer)} is editing</span>`:''}</button>`;
    };
    for(const v of ['board','list','archive']){
      el(`[data-do="${v}"]`)?.classList.toggle('selected',v===view);
      el(`[data-do="${v}"]`)?.setAttribute('aria-pressed',String(v===view));
    }
    const scroll=target.scrollLeft;
    const focus=target.contains(document.activeElement)?(document.activeElement as HTMLElement).dataset.card:undefined;
    target.className=view==='board'?'board':'tg-list';
    target.innerHTML=view==='board'?lanes.map(l=>{
      const cards=visible.filter(t=>t.lane_id===l.id);
      return `<section class="lane" data-column="${e(l.id)}">
        <div class="lane-heading"><span class="status-dot ${e(l.status)}"></span><h2>${e(l.name)}</h2><span class="count">${cards.length}</span></div>
        <div class="lane-cards">${cards.map(card).join('')}</div>
        <button class="lane-add" data-add="${e(l.id)}">+ Add work item</button></section>`;
    }).join(''):visible.map(card).join('')||'<p class="quiet-state">No matching tasks.</p>';
    target.scrollLeft=scroll;
    if(focus) el(`[data-card="${CSS.escape(focus)}"]`)?.focus({preventScroll:true});
    status();
  }

  function presence(id:string){
    lastPresence=Date.now();
    void request({action:'editing',id}).catch(()=>{}); // Advisory, expires independently.
  }
  function closeEditor(){
    if(base && root.isConnected) presence('');
    editor().close();
    editor().innerHTML='';
    base=undefined;
    groupDraft=undefined;
    dirty=false;
  }
  async function cancelEditor(){
    if(saving) return;
    if((!dirty&&!editor().querySelector('.wf-editor[data-changed]'))||await confirm('Discard unsaved edits?',{title:'Together',kind:'warning'})) closeEditor();
  }
  function edit(t?:Task,laneId?:string,group?:Module|Label){
    if(!data||saving||editor().open) return;
    base=t;
    const {project,lanes,modules,cycles,labels}=data;
    const select=(caption:string,key:string,items:{id:string,name:string}[],value?:string|null,optional=false)=>
      `<label>${caption}<select name="${key}">${optional?'<option value="">None</option>':''}
        ${items.map(item=>option(item.id,item.name,value)).join('')}</select></label>`;
    const choices=(items:string[])=>items.map(name=>({id:name,name}));
    editor().innerHTML=`<div class="eyebrow">${e(project.name)}</div>
      <div class="dialog-heading"><h2>${t?e(project.key)+'-'+t.number:'New task'}</h2>
        ${btn('cancel','Close')}</div>
      ${t?'<p class="task-author">Created by '+e(creatorsName(t))+'</p>':''}
      <div id="tg-edit-status" role="status"></div>
      <div id="tg-edit-alert" role="alert"></div>
      <div id="tg-conflict" aria-live="polite"></div>
      <form id="tg-task"><fieldset>
        <label>Title<input name="title" value="${e(t?.title)}" required autofocus></label>
        <div class="form-grid">
          ${select('Lane','lane_id',lanes,t?.lane_id??laneId)}
          ${select('Priority','priority',choices(['none','low','medium','high','urgent']),t?.priority)}
          ${select('Type','kind',choices(['task','bug','feature','improvement']),t?.kind)}
          <label>Due date<input type="date" name="due_date" value="${e(t?.due_date)}"></label>
          ${select('Module','module_id',modules,t?.module_id??(section==='modules'?group?.id:undefined),true)}
          ${select('Cycle','cycle_id',cycles,t?.cycle_id,true)}
        </div>
        <div class="tg-row">${labels.map(l=>`<label class="checkbox"><input type="checkbox" name="label_ids" value="${e(l.id)}"${(t?.label_ids.includes(l.id)||(section==='labels'&&group?.id===l.id))?' checked':''}>${e(l.name)}</label>`).join('')}</div>
        ${t?'<section id="tg-files"></section>':''}
        <label>Notes<textarea name="notes" rows="4">${e(t?.notes)}</textarea></label>
        <div class="dialog-actions">
          ${host()&&t?btn('archive-card','Archive task'):''}
          <button type="submit" class="primary">${t?'Save changes':'Create task'}</button>
        </div>
      </fieldset></form>
      ${t?'<section class="wf-editor"></section>':''}
      ${btn('end',host()?'End session':'Leave','tg-emergency')}`;
    el('#tg-task').oninput=()=>{dirty=true;};
    if(t) {
      mountEditor(el('.wf-editor'),data.tasks,data,project.key,t,state.name??'',host(),async op=>{
        await saveWorkspaceOp(op)
        if(editor()?.open&&base?.id===t.id)closeEditor()
      },id=>{
        const item=data?.tasks.find(o=>o.id===id)
        if(item){closeEditor();edit(item)}
      },()=>dirty||Boolean(el('#tg-conflict')?.textContent))
      presence(t.id);
      chat?.attachments(el('#tg-files'),t.id);
    }
    editor().showModal();
    status();
  }
  function conflict(){
    if(!editor().open||!base||!data||saving) return;
    const latest=data.tasks.find(t=>t.id===base!.id);
    const changed=JSON.stringify(latest)!==JSON.stringify(base);
    for(const b of editor().querySelectorAll('button[type=submit], [data-do=archive-card]')){
      b.toggleAttribute('data-conflict',changed);
    }
    const {lanes,modules,cycles,labels}=data;
    el('#tg-conflict').innerHTML=!changed?'':!latest?
      'This task is no longer active. Copy any unsaved text before closing.':
      `<strong>This card changed. Compare with your draft below.</strong>
       <div class="tg-latest">${e(latest.title)}<br>${e([
         lanes.find(l=>l.id===latest.lane_id)?.name,latest.priority,latest.kind,
         latest.due_date||'No deadline',modules.find(m=>m.id===latest.module_id)?.name,
         cycles.find(c=>c.id===latest.cycle_id)?.name,
         ...labels.filter(l=>latest.label_ids.includes(l.id)).map(l=>l.name)
       ].filter(Boolean).join(' · '))}<br>${e(latest.notes)}</div>
       <div class="tg-row">${btn('latest','Use latest')}${btn('review','Review my changes')}</div>`;
    status();
  }
  function orders(source:string,dest:string){
    const inLane=(id:string)=>data!.tasks.filter(t=>t.lane_id===id).map(t=>t.id);
    return {[source]:inLane(source),[dest]:inLane(dest)};
  }
  function update(next:State){
    if(!root.isConnected) return;
    if(next.mode==='idle'){finish(next.notice||'Session ended');return;}
    if(next.seq!==undefined && state.seq!==undefined && next.seq<state.seq) return;
    const prev=state;
    state=next;
    if(!timer) timer=setInterval(()=>void poll(),400);
    if(next.mode==='joining'||(!data&&!next.snapshot)){
      if(prev.mode==='idle') setup('Waiting for host','<p>Your request was sent. The host must approve before sharing starts.</p>','end');
      return;
    }
    const first=!data;
    if(next.snapshot) data=next.snapshot;
    if(next.archived) archived=next.archived;
    if(first) workspace();
    if(!next.peer||next.peer!==prev.peer) feed=undefined;
    if(next.chat) feed=next.chat;
    chat?.update(feed,next.name??'',next.peerOnline===true&&!paused());
    if(first||prev.mode!==next.mode||prev.peer!==next.peer||prev.peerOnline!==next.peerOnline||prev.pending!==next.pending||prev.closed!==next.closed) participants();
    if(first||next.snapshot||next.editing!==prev.editing){
      drawBoard();
      conflict();
    }
    status();
  }
  async function poll(){
    if(busy||polling||!root.isConnected) return;
    const ticket=attempt;
    polling=true;
    try{
      const next=await request({action:'status',seq:data?state.seq:undefined,
        chat:feed?{epoch:feed.epoch,revision:feed.revision,sync:feed.sync}:undefined});
      if(ticket===attempt) update(next);
      if(base&&Date.now()-lastPresence>4000&&!paused()) presence(base.id);
    }catch(err){report(String(err));}
    finally{polling=false;}
  }
  async function saveWorkspaceOp(op:NoteOp|PeopleOp|WorkflowOp){
    if(!data||saving||busy||paused()) throw new Error('Wait for the current action to finish.');
    saving=true;
    attempt++;
    status();
    try{
      const response=await request({action:'save',op});
      attempt++;
      update(response);
    }finally{
      saving=false;
      if(root.isConnected) status();
    }
  }
  async function removeProject(){
    if(!data||!host()||saving||busy) return;
    if(panel?.dirty()){report('Save or cancel your draft note before deleting the project.');return;}
    busy=true;
    attempt++;
    try{
      if(await invoke<boolean>('delete_project',{projectId:data.project.id})){
        finish('Project deleted. A recovery copy was saved in backups.');
      }
    }catch(error){report(String(error));}
    finally{busy=false;}
  }
  async function save(op:Request){
    if(saving||paused()||!data||busy) return;
    saving=true;
    attempt++;
    const fields=el<HTMLFieldSetElement>('#tg-task fieldset');
    if(fields) fields.disabled=true;
    report('');
    status();
    try{
      const response=await request({action:'save',op});
      if(!root.isConnected) return;
      attempt++;
      if(editor().open) closeEditor();
      update(response);
    }catch(err){
      if(root.isConnected) report(String(err));
    }finally{
      saving=false;
      if(fields) fields.disabled=false;
      if(root.isConnected){conflict();status();}
    }
  }
  async function submit(form:HTMLFormElement){
    if(busy||saving) return;
    const d=new FormData(form);
    const val=(k:string)=>String(d.get(k)??'');
    if(form.id==='tg-group-form'&&groupDraft){
      const {collection,item}=groupDraft;
      return save({kind:'group',collection,base:item,name:val('name').trim(),color:collection==='labels'?val('color'):undefined});
    }
    if(form.id==='tg-task'){
      if(paused()||form.querySelector('[data-conflict]')) return;
      const lane_id=val('lane_id');
      const task={...base,title:val('title'),lane_id,notes:val('notes'),priority:val('priority'),kind:val('kind'),
        due_date:val('due_date')||null,module_id:val('module_id')||null,cycle_id:val('cycle_id')||null,
        label_ids:d.getAll('label_ids')};
      await save(base?{kind:'edit',base,task,orders:lane_id===base.lane_id?undefined:orders(base.lane_id,lane_id)}:
        {kind:'create',task});
      return;
    }
    const name=val('name').trim(),password=val('password');
    if(!name){
      report('Enter your name to collaborate.');
      el<HTMLInputElement>('input[name=name]').focus();
      return;
    }
    if(!mayConnect()) return;
    if(form.id==='tg-host'){
      const project_id=val('project_id');
      if([...drafts.values()].some(t=>t.project_id===project_id)){
        report('Save your local edits in this project before sharing.');return;
      }
      await command({action:'host',...selection(),project_id,address:val('address'),name,password});
    }else if(form.id==='tg-join'){
      if(routePending) return;
      if(chosen&&(!d.has('verified')||val('invite')!==chosen.invite)) return;
      await command({action:'join',...selection(),invite:val('invite').trim(),name,password});
    }
  }
  async function command(req:Request){
    if(busy) return;
    busy=true;
    attempt++;
    const controls=[...root.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
    controls.forEach(b=>b.disabled=true);
    report('');
    root.setAttribute('aria-busy','true');
    try{
      const response=await request(req);
      if(req.action==='networks') (req.join?joinForm:hostForm)(response.adapters??[]);
      else update(response);
    }catch(err){report(String(err));}
    finally{
      controls.forEach(b=>b.disabled=false);
      root.removeAttribute('aria-busy');
      busy=false;
      if(data && root.isConnected) status();
    }
  }
  async function click(button:HTMLButtonElement){
    if(busy) return;
    const {do:action,card,add,restore,gantt,dashboard}=button.dataset;
    if(button.dataset.spaceLink==='people')return navigate(button.dataset.spaceLink);
    if(gantt||dashboard) return edit(data!.tasks.find(t=>t.id===(gantt??dashboard)));
    if(data && (section==='modules'||section==='labels')){
      const {groupNew,groupAdd,groupEdit,groupDelete}=button.dataset;
      if(groupNew!==undefined) return groupDialog(section);
      const item=data[section].find(t=>t.id===(groupAdd||groupEdit||groupDelete));
      if(item&&groupEdit) return groupDialog(section,item);
      if(item&&groupDelete&&host()){
        const collection=section;
        if(await confirm(`Remove “${item.name}” from this project and its work items? All work items will be kept.`, {kind:'warning',title:'Remove group'}))
          await save({kind:'group',collection,base:item,remove:true});
        return;
      }
      if(item&&groupAdd) return edit(undefined,undefined,item);
    }
    if(card) return edit(data!.tasks.find(t=>t.id===card));
    if(add) return edit(undefined,add);
    if(restore) return save({kind:'restore',id:restore});
    if(action?.startsWith('room-')) return chooseRoom(rooms[Number(action.slice(5))]);
    switch(action){
      case 'delete-project': return removeProject();
      case 'close': return finish();
      case 'home': return home();
      case 'host-form': return command({action:'networks'});
      case 'join-form': return command({action:'networks',join:true});
      case 'scan': return discover();
      case 'manual': return chooseRoom();
      case 'generate':case 'reveal':{
        const input=el<HTMLInputElement>('[name=password]');
        if(action==='generate'){
          input.value=Array.from(crypto.getRandomValues(new Uint8Array(20)),v=>'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[v%32]).join('');
          input.type='text';
        }else input.type=input.type==='text'?'password':'text';
        el('[data-do=reveal]').textContent=input.type==='text'?'Hide':'Show';
        return;
      }
      case 'copy-invite':
        try{await navigator.clipboard.writeText(state.invite!);el('#tg-live').textContent='Invite copied. Send privately and share the password separately.';}
        catch{
          const input=document.createElement('input');
          input.style.position='fixed';input.style.opacity='0';
          input.readOnly=true;input.value=state.invite!;input.setAttribute('aria-label','Invite');
          el('#tg-session-panel').append(input);input.select();
          try{
            if(!document.execCommand('copy')) report('Clipboard unavailable. Allow clipboard access and try again.');
          }finally{input.remove();}
        }
        return;
      case 'approve':case 'decline':return command({action,pending:state.pending});
      case 'remove':
        if(await confirm('Remove this guest and close joining?',{title:'Together',kind:'warning'})) await command({action});
        return;
      case 'end':
        if(state.mode==='joining'||await canLeave()) await command({action});
        return;
      case 'archive': if(host()) navigate('archive');return;
      case 'board':case 'list':
        layout=action;
        if(section==='work') drawBoard();else navigate('work');
        return;
      case 'new':return edit();
      case 'cancel':return cancelEditor();
      case 'archive-card':
        if(base&&await confirm('Archive this task and discard unsaved edits?',{title:'Together',kind:'warning'}))
          await save({kind:'archive',base});
        return;
      case 'latest':case 'review':{
        const latest=data?.tasks.find(t=>t.id===base?.id);
        if(!latest) return;
        if(action==='latest'){closeEditor();edit(latest);}
        else{
          base=latest;conflict();report('Review all fields before saving. Your draft will replace the latest version.');
        }
      }
    }
  }

  root.onsubmit=ev=>{ev.preventDefault();void submit(ev.target as HTMLFormElement);};
  root.onclick=ev=>{
    const button=(ev.target as Element).closest('button');
    if(button&&!button.matches('[type=submit],[data-ws]')) void click(button);
  };
  root.oncancel=ev=>{
    ev.preventDefault();
    if(busy||editor()?.open) return;
    if(state.mode==='idle') finish();
    else if(state.mode==='joining') void command({action:'end'});
  };
  root.onkeydown=ev=>{
    ev.stopPropagation();
    if(ev.key==='F5') ev.preventDefault();
    if(!ev.ctrlKey) return;
    if(['0','k','e','n','r'].includes(ev.key.toLowerCase())) ev.preventDefault();
    if(!editor()?.open&&data){
      if(ev.key.toLowerCase()==='k'){navigate('work');el('#tg-search').focus();}
      if(ev.key.toLowerCase()==='n'&&!paused()) edit();
    }
  };
  root.ondragstart=ev=>{
    const card=(ev.target as Element).closest<HTMLElement>('[data-card]');
    if(!card||paused()||saving||busy){ev.preventDefault();return;}
    drag=data?.tasks.find(t=>t.id===card.dataset.card);
    if(ev.dataTransfer) ev.dataTransfer.effectAllowed='move';
  };
  root.ondragover=ev=>{
    if(!drag) return;
    ev.preventDefault();
    const lane=(ev.target as Element).closest('[data-column]');
    for(const node of root.querySelectorAll('[data-column]')) node.classList.toggle('drag-over',node===lane);
  };
  function clearDrag(){
    drag=undefined;
    root.querySelectorAll('.drag-over').forEach(n=>n.classList.remove('drag-over'));
  }
  root.ondragend=clearDrag;
  root.ondrop=ev=>{
    if(!drag||!data) return;
    ev.preventDefault();
    const target=ev.target as Element;
    const lane_id=target.closest<HTMLElement>('[data-column]')?.dataset.column;
    const anchor=target.closest<HTMLElement>('[data-card]')?.dataset.card;
    if(lane_id&&anchor!==drag.id){
      const lane=data.tasks.filter(t=>t.lane_id===lane_id&&t.id!==drag!.id);
      const index=anchor?lane.findIndex(t=>t.id===anchor):lane.length;
      if(index>=0) void save({kind:'move',base:drag,lane_id,index,orders:orders(drag.lane_id,lane_id)});
    }
    clearDrag();
  };
  home();
  root.showModal();
  if(initial) update(initial);
  void getCurrentWindow().onCloseRequested(async ev=>{
    if((busy||state.mode!=='idle')&&!await canLeave()) ev.preventDefault();
  }).then(stop=>{if(root.isConnected) unlisten=stop;else stop();}).catch(err=>report(String(err)));
  return done;
}
