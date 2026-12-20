import { invoke } from '@tauri-apps/api/core';
import { save } from '@tauri-apps/plugin-dialog';
import { writeFile } from '@tauri-apps/plugin-fs';
import { escapeHtml as e } from './domain.mjs';
import './chat.css';

type Attachment={name:string; size:number; sha256:string};
type Message={id:string; author:string; at:number; text?:string; file?:Attachment; fromHost?:boolean; restored?:boolean; taskKey?:string; taskId?:string};
export type ChatFeed={epoch:string; revision:number; messages:Message[]; saved?:boolean; sync?:'syncing'|'saved'|'error'; more?:boolean};
export type ChatReply={data?:string; messages?:Message[]; more?:boolean};

const chunkSize=196608, limit=10*1024*1024;
const hex=(bytes:Uint8Array)=>Array.from(bytes,n=>n.toString(16).padStart(2,'0')).join('');
const digest=async (bytes:Uint8Array<ArrayBuffer>)=>hex(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)));
const fileSize=(n:number)=>n<1024?`${n} B`:n<1048576?`${Math.ceil(n/1024)} KB`:`${(n/1048576).toFixed(1)} MB`;
function encode(bytes:Uint8Array){
  let raw='';
  for(let i=0;i<bytes.length;i+=8192) raw+=String.fromCharCode(...bytes.subarray(i,i+8192));
  return btoa(raw);
}
function basename(input:string){
  const name=(input.split(/[\\/]/).pop()||'')
    .replace(/[\p{C}<>:"/\\|?*]/gu,'_').slice(0,160).trim().replace(/[. ]+$/,'');
  if(!name||/^(con|prn|aux|nul|conin\$|conout\$|com\d|lpt\d) *(?:\.|$)/i.test(name)) return 'attachment.download';
  return name;
}

type Post=(op:Record<string,unknown>)=>Promise<ChatReply>;
type Thread={id:string; project:string; projectId:string; peer:string; host:boolean; at:number};
const threads=()=>invoke<Thread[]>('together',{request:{action:'offline_list'}});
const localChat=<T=ChatReply>(id:string,op:Record<string,unknown>)=>
  invoke<T>('together',{request:{action:'offline_chat',id,op}});

async function download(message:Message|undefined,transmit:Post,progress:(percent:number)=>void,
                        check:()=>void,cancel:HTMLButtonElement,status:HTMLElement){
  const id=message?.id,attachment=message?.file;
  if(!id||!attachment||!/^[a-f0-9]{32}$/.test(id)||
     !Number.isSafeInteger(attachment.size)||attachment.size<1||attachment.size>limit)
    throw new Error('Invalid attachment.');
  const bytes=new Uint8Array(attachment.size);
  for(let offset=0;offset<bytes.length;offset+=chunkSize){
    const {data}=await transmit({kind:'file_read',id,offset});
    const length=Math.min(bytes.length-offset,chunkSize);
    if(!data||data.length!==4*Math.ceil(length/3)) throw new Error('Incomplete file.');
    const raw=atob(data);
    if(raw.length!==length) throw new Error('Unexpected file length.');
    for(let i=0;i<length;i++) bytes[offset+i]=raw.charCodeAt(i);
    progress(100*(offset+length)/bytes.length);
  }
  if(await digest(bytes)!==attachment.sha256) throw new Error('File verification failed. Nothing was saved.');
  check();
  cancel.hidden=true;
  const name=basename(attachment.name);
  const unsafe=/\.(exe|cmd|bat|com|ps1|url|lnk|scr|js|jse|vbs|vbe|wsf|msi|hta|reg|pif|cpl|scf)$/i.test(name);
  const path=await save({title:'Save verified file',defaultPath:unsafe?name+'.download':name});
  check();
  if(path) await writeFile(path,bytes);
  check();
  status.textContent=path?'File saved.':'Save cancelled.';
}

type Linked={message:Message;thread?:Thread};
function filePanel(slot:HTMLElement,taskId:string,live:boolean){
  slot.classList.add('tg-attachments');
  slot.innerHTML=`<h3>Files</h3>
    <div class="tg-attachment-list">Loading files…</div>
    <div class="chat-attach">
      ${live?'<input type="file" aria-label="Choose work item file"><button type="button" data-attach>Attach file</button>':''}
      <button type="button" data-cancel hidden>Cancel</button>
    </div>
    <div class="tg-attachment-status" role="status"></div>`;
  const status=slot.querySelector<HTMLElement>('.tg-attachment-status')!;
  const list=slot.querySelector<HTMLElement>('.tg-attachment-list')!;
  const cancel=slot.querySelector<HTMLButtonElement>('[data-cancel]')!;
  const file=slot.querySelector<HTMLInputElement>('input');
  const attach=slot.querySelector<HTMLButtonElement>('[data-attach]');
  const current=()=>list.isConnected;
  let entries:Linked[]=[];
  function show(items:Linked[]){
    entries=items;
    list.innerHTML=entries.map(({message:m,thread},index)=>`<div>
      <span>${e(basename(m.file!.name))}<small>${fileSize(m.file!.size)} · ${e(m.author)}${thread?' · '+e(thread.peer):''}</small></span>
      <button type="button" data-download="${e(m.id)}" data-entry="${index}">Save file…</button></div>`).join('')||
      '<span>No files attached.</span>';
  }
  function controls(locked:boolean){
    if(file&&attach){file.disabled=locked;attach.disabled=locked||!file.files?.length;}
    for(const button of list.querySelectorAll<HTMLButtonElement>('button')) button.disabled=locked;
  }
  return {taskId,file,attach,status,cancel,list,current,controls,show,
    entry:(ev:MouseEvent)=>{
      const button=(ev.target as Element).closest<HTMLButtonElement>('button[data-entry]');
      return button&&!button.disabled?entries[Number(button.dataset.entry)]:undefined;
    }};
}

export function offlineAttachments(slot:HTMLElement,projectId:string,taskId:string){
  const panel=filePanel(slot,taskId,false);
  const {status,list,cancel,current}=panel;
  void threads().then(async all=>{
    const items:Linked[]=[];
    for(const thread of all.filter(t=>t.host&&t.projectId===projectId)){
      if(!current()) return;
      const reply=await localChat(thread.id,{kind:'task_files',taskId});
      for(const message of reply.messages??[]) if(message.file) items.push({message,thread});
    }
    if(current()) panel.show(items.sort((a,b)=>b.message.at-a.message.at));
  }).catch(err=>{list.textContent=String(err);});
  list.onclick=async ev=>{
    const item=panel.entry(ev);
    if(!item?.thread) return;
    const id=item.thread.id;
    let cancelled=false;
    const check=()=>{if(cancelled||!current()) throw new Error('Transfer cancelled.');};
    panel.controls(true);
    cancel.hidden=false;cancel.onclick=()=>{cancelled=true;};
    status.textContent='Checking file…';
    try{
      await download(item.message,async op=>{
        check();
        const reply=await localChat(id,op);
        check();
        return reply;
      },percent=>{status.textContent=`Reading · ${Math.round(percent)}%`;},check,cancel,status);
    }catch(err){status.textContent=String(err);}
    finally{cancel.hidden=true;panel.controls(false);}
  };
}

export function mountOfflineChat():()=>void {
  const slot=document.createElement('section'),toggle=document.createElement('button');
  slot.id='tg-chat';toggle.id='tg-chat-toggle';
  slot.setAttribute('aria-label','Saved conversations');
  return mountChat(slot,toggle,()=>Promise.reject('Select a conversation.'),false,true).dispose;
}

export function mountChat(slot:HTMLElement,toggle:HTMLButtonElement,post:Post,host:boolean,offline=false){
  let feed:ChatFeed|undefined,self='',online=false,unread=0,disposed=false;
  let messages:Message[]=[],more=false,loading=false,generation=0;
  const byId=new Map<string,Message>();
  const mine=(m:Message)=>typeof m.fromHost==='boolean'?m.fromHost===host:m.author===self;
  const canDownload=(m:Message)=>offline||!!m.taskId||!mine(m)||!!(feed?.saved&&m.restored);
  type Job={cancelled:boolean;upload?:string};
  let job:Job|undefined;
  const upload=Symbol('upload');
  slot.hidden=true;
  slot.innerHTML=`
    <header><strong id="tg-chat-title">Session chat</strong><span>10 MiB per file · 32 MiB per session</span><button type="button" id="tg-chat-close" aria-label="Close chat">×</button></header>
    <select aria-label="Saved conversations" id="tg-chat-conversations"></select>
    <div id="tg-chat-summary"></div>
    <button type="button" id="tg-chat-earlier" hidden>Load earlier messages</button>
    <div id="tg-chat-log" role="log" aria-label="Session messages" tabindex="0"></div>
    <div class="chat-compose">
      <textarea id="tg-chat-text" aria-label="Message" rows="2" maxlength="2000" placeholder="Message your coworker · Shift + Enter for a new line"></textarea>
      <button type="button" class="primary" id="tg-chat-send">Send</button>
    </div>
    <div class="chat-attach">
      <input type="file" aria-label="Choose file to share" id="tg-chat-file">
      <button type="button" id="tg-chat-share">Send file</button>
      <button type="button" id="tg-chat-cancel" hidden>Cancel</button>
    </div>
    <div role="status" id="tg-chat-status"></div>`;
  const get=<T extends HTMLElement>(key:string)=>slot.querySelector<T>('#tg-chat-'+key)!;
  const text=get<HTMLTextAreaElement>('text'),file=get<HTMLInputElement>('file');
  const send=get<HTMLButtonElement>('send'),share=get<HTMLButtonElement>('share'),cancel=get<HTMLButtonElement>('cancel');
  const log=get('log'),status=get('status'),earlier=get<HTMLButtonElement>('earlier');
  toggle.type='button';
  toggle.setAttribute('aria-controls',slot.id);
  toggle.innerHTML=`<span class="sr-only">Chat</span><svg viewBox="0 0 28 28" width="29" height="29" fill="none"
    stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 22.5V8a4 4 0 0 1 4-4h12a4 4 0 0 1 4 4v9a4 4 0 0 1-4 4H10l-6 4z"/><path d="M9 10h10M9 15h7"/></svg>`;
  document.body.append(toggle,slot);
  const picker=get<HTMLSelectElement>('conversations');
  let available:Thread[]=[];
  async function openThread(){
    const selected=available.find(item=>item.id===picker.value);
    clear();feed=undefined;online=false;
    log.hidden=!selected;
    get('summary').textContent='';
    controls();status.textContent='';
    if(!selected) return;
    const ticket=generation;
    host=selected.host;
    post=op=>localChat(selected.id,op);
    status.textContent='Loading conversation…';
    try{
      const result=await localChat<ChatFeed>(selected.id,{kind:'feed'});
      if(disposed||ticket!==generation) return;
      update({...result,saved:true},'',true);
      log.scrollTop=log.scrollHeight;
    }catch(err){if(ticket===generation) status.textContent=String(err);}
  }
  async function loadThreads(){
    const ticket=generation;
    picker.disabled=true;status.textContent='Loading conversations…';
    try{
      const all=await threads();
      if(disposed||ticket!==generation) return;
      available=all;
      picker.replaceChildren(new Option(all.length?'Select a conversation':'No saved conversations',''));
      for(const t of all){
        const date=new Date(t.at).toLocaleDateString();
        picker.add(new Option(`${t.project} · ${t.peer} (${t.host?'guest':'host'}) · ${date}`,t.id));
      }
      picker.disabled=!all.length;status.textContent='';
      if(!all.length) get('summary').textContent='Host or join a project in Together to start a conversation.';
    }catch(err){if(ticket===generation) status.textContent=String(err);}
  }
  picker.hidden=!offline;
  picker.onchange=()=>void openThread();
  if(offline){
    log.hidden=true;
    get('title').textContent='Saved chats';
    for(const el of slot.querySelectorAll<HTMLElement>('.chat-compose,.chat-attach input,#tg-chat-share,header span')) el.hidden=true;
  }
  function badge(){
    toggle.setAttribute('aria-expanded',String(!slot.hidden));
    toggle.querySelector('span')!.textContent=unread?`Chat (${unread})`:'Chat';
    toggle.title=slot.hidden?'Open chat':'Close chat';
    if(unread) toggle.dataset.unread=unread>99?'99+':String(unread);
    else delete toggle.dataset.unread;
  }
  let panel:ReturnType<typeof filePanel>|undefined,fetchId=0;
  async function refreshFiles(){
    const view=panel;
    if(!view?.current()) return;
    const ticket=++fetchId;
    if(!feed?.saved||!online){
      view.list.textContent='Files are available when both people are connected with saved chat.';
      return;
    }
    try{
      const reply=await post({kind:'task_files',epoch:feed.epoch,taskId:view.taskId});
      if(fetchId!==ticket||disposed||!view.current()) return;
      view.show((reply.messages??[]).filter(m=>m.file).map(message=>({message})));
      controls();
    }catch(err){if(ticket===fetchId) view.list.textContent=String(err);}
  }
  function attachments(target:HTMLElement,taskId:string){
    const view=filePanel(target,taskId,true);
    panel=view;
    view.file!.oninput=ev=>ev.stopPropagation();
    view.file!.onchange=ev=>{ev.stopPropagation();controls();};
    view.attach!.onclick=()=>void run(upload,view);
    view.cancel.onclick=()=>stop(view.cancel,view.status);
    view.list.onclick=ev=>{
      const item=view.entry(ev);
      if(item) void run(item.message.id,view,item.message);
    };
    controls();void refreshFiles();
  }
  function summary(){
    const sync=feed?.sync;
    get('summary').textContent=offline?
      'Read-only · Local copy.'+(!host&&sync!=='saved'?' Rejoin to sync any missing files or messages.':''):
      !feed?.saved?'Session only · Latest 100 messages':
      host?'Messages and files are saved on the host for this project and guest profile.':
      sync==='saved'?'Saved on this computer and the host.':
      sync==='syncing'?'Saving messages and files for offline use…':
      sync==='error'?'Offline copy incomplete. Rejoin to resume syncing.':'Saved on the host for this project and guest profile.';
  }
  function controls(){
    const locked=!!job||!online||!feed;
    panel?.controls(locked||!feed?.saved);
    if(offline&&feed) picker.disabled=!!job;
    earlier.hidden=!more;
    earlier.disabled=locked||loading;
    earlier.textContent=loading?'Loading…':'Load earlier messages';
    send.disabled=offline||locked||!text.value.trim();
    share.disabled=offline||locked||!file.files?.length;
    file.disabled=offline||locked;
    text.readOnly=offline||!!job;
    for(const b of log.querySelectorAll<HTMLButtonElement>('[data-download]')) b.disabled=locked;
    if(!offline&&(!online||!feed)) status.textContent='Chat is available when both people are connected with compatible apps.';
  }
  const savedTime=new Intl.DateTimeFormat(undefined,{dateStyle:'medium',timeStyle:'short'});
  const sessionTime=new Intl.DateTimeFormat(undefined,{hour:'numeric',minute:'2-digit'});
  function draw(batch:Message[],prepend=false){
    const nearBottom=log.scrollHeight-log.scrollTop-log.clientHeight<45;
    const height=log.scrollHeight,top=log.scrollTop;
    const saved=!!feed?.saved;
    get('title').textContent=offline?'Saved chats':saved?'Project chat':'Session chat';
    summary();
    const markup=batch.map(m=>{
      const own=mine(m);
      const date=new Date(m.at);
      const time=Number.isFinite(date.valueOf())?(saved?savedTime:sessionTime).format(date):'';

      return `<article class="chat-message" data-mine="${own}" data-restored="${!!m.restored}">
        <strong>${e(own&&!m.restored&&!offline?'You':m.author)}</strong><time>${e(time)}</time>
        ${m.file?`<div>${m.taskKey?`<b>${e(m.taskKey)}</b>`:''}${e(basename(m.file.name))} · ${fileSize(m.file.size)}
        ${!canDownload(m)?'':`<button type="button" data-download="${e(m.id)}">Save file…</button>`}</div>`:
        `<p>${e(m.text)}</p>`}</article>`;
    }).join('');
    if(!messages.length){
      log.innerHTML=`<div class="chat-empty">${saved?'No messages yet.':'Messages and files are available only during this session.'}</div>`;
    }else if(saved){
      log.querySelector('.chat-empty')?.remove();
      log.insertAdjacentHTML(prepend?'afterbegin':'beforeend',markup);
    }else log.innerHTML=markup;
    log.scrollTop=prepend?top+log.scrollHeight-height:nearBottom?log.scrollHeight:top;
  }
  earlier.onclick=async()=>{
    const before=messages[0]?.id;
    if(!before||!online||!feed?.saved||!more||loading||job||disposed) return;
    const ticket=generation;
    loading=true;
    status.textContent='';
    controls();
    try{
      const page=await post({kind:'chat_before',epoch:feed.epoch,before});
      if(ticket!==generation||disposed||!online) return;
      if(!Array.isArray(page.messages)) throw new Error('Could not load earlier messages.');
      const older=page.messages.filter(m=>!byId.has(m.id));
      for(const item of older) byId.set(item.id,item);
      messages=[...older,...messages];
      more=!!page.more&&older.length>0;
      draw(older,true);
      if(!more) log.focus({preventScroll:true});
    }catch(err){
      if(ticket===generation) status.textContent=String(err);
    }finally{
      if(ticket===generation){loading=false;controls();}
    }
  };
  function clear(){
    generation++;fetchId++;
    if(panel){panel.cancel.hidden=true;panel.status.textContent='';panel.file!.value='';panel.list.replaceChildren();}
    loading=false;more=false;
    messages=[];byId.clear();
    log.replaceChildren();
    if(job) job.cancelled=true;
    job=undefined;
    text.value='';file.value='';status.textContent='';
    unread=0;cancel.hidden=true;badge();
  }
  async function run(id?:string|typeof upload,view?:ReturnType<typeof filePanel>,linked?:Message){
    const file=view?.file??get<HTMLInputElement>('file');
    const status=view?.status??get('status'),cancel=view?.cancel??get<HTMLButtonElement>('cancel');
    if(!feed||!online||job||disposed||(offline&&(!id||id===upload))) return;
    const epoch=feed.epoch;
    const current:Job={cancelled:false};
    job=current;
    const check=()=>{
      if(disposed||(view&&!view.current())||current.cancelled||job!==current||!online||feed?.epoch!==epoch)
        throw new Error('Transfer interrupted.');
    };
    async function transmit(op:Record<string,unknown>){
      check();
      const result=await post({...op,epoch});
      check();
      return result;
    }
    const progress=(percent:number)=>{status.textContent=`Transferring · ${Math.round(percent)}%`;};
    controls();
    try{
      if(id===undefined){
        const message=text.value.trim();
        if(!message||Array.from(message).length>2000) throw new Error('Enter up to 2,000 characters.');
        status.textContent='Sending…';
        await transmit({kind:'chat',text:message});
        text.value='';text.focus();status.textContent='';
        return;
      }
      cancel.hidden=false;
      if(id===upload){
        const selected=file.files?.[0];
        if(!selected||!selected.size||selected.size>limit) throw new Error('Choose a nonempty file up to 10 MiB.');
        status.textContent='Preparing file…';
        const bytes=new Uint8Array(await selected.arrayBuffer());
        if(bytes.length!==selected.size) throw new Error('The file changed. Choose it again.');
        const hash=await digest(bytes);
        check();
        const key=hex(crypto.getRandomValues(new Uint8Array(16)));
        current.upload=key;
        await transmit({kind:'file_begin',...(view?{taskId:view.taskId}:{}),id:key,name:basename(selected.name),size:bytes.length,sha256:hash});
        for(let offset=0;offset<bytes.length;offset+=chunkSize){
          const chunk=bytes.subarray(offset,offset+chunkSize);
          if(offset+chunk.length===bytes.length) cancel.hidden=true;
          await transmit({kind:'file_chunk',id:key,offset,data:encode(chunk)});
          progress(100*(offset+chunk.length)/bytes.length);
        }
        file.value='';status.textContent=view?'File attached.':'File sent.';
        if(view) void refreshFiles();
      }else{
        const message=linked??byId.get(id);
        if(!message||(!linked&&!canDownload(message))) throw new Error('Invalid attachment.');
        await download(message,transmit,progress,check,cancel,status);
      }
    }catch(err){
      if(current.upload&&feed?.epoch===epoch&&online&&!disposed)
        await post({kind:'file_cancel',epoch,id:current.upload}).catch(()=>{});
      if(current===job) status.textContent=current.cancelled?'Transfer cancelled.':String(err);
    }finally{
      if(current===job){job=undefined;cancel.hidden=true;controls();}
    }
  }
  text.oninput=controls;
  text.onkeydown=ev=>{
    if(ev.key==='Enter'&&!ev.shiftKey&&!ev.isComposing){ev.preventDefault();if(!send.disabled) void run();}
  };
  file.onchange=controls;
  send.onclick=()=>void run();
  share.onclick=()=>void run(upload);
  function stop(button:HTMLElement,label:HTMLElement){
    if(job){job.cancelled=true;button.hidden=true;label.textContent='Cancelling…';}
  }
  cancel.onclick=()=>stop(cancel,status);
  log.onclick=ev=>{
    const button=(ev.target as Element).closest<HTMLButtonElement>('button[data-download]');
    if(button&&!button.disabled&&button.dataset.download) void run(button.dataset.download);
  };
  function close(){
    slot.hidden=true;
    if(offline){available=[];picker.replaceChildren();clear();feed=undefined;online=false;log.hidden=true;get('summary').textContent='';controls();}
    badge();toggle.focus();
  }
  get('close').onclick=close;
  slot.onkeydown=ev=>{
    ev.stopPropagation();
    if(ev.key==='Escape'&&!ev.isComposing){ev.preventDefault();close();}
  };
  toggle.onclick=()=>{
    if(!slot.hidden){close();return;}
    slot.hidden=false;
    unread=0;log.scrollTop=log.scrollHeight;
    if(offline){get('close').focus();void loadThreads();}
    else text.focus();
    badge();
  };
  if(!offline) draw([]);
  badge();controls();
  function update(next:ChatFeed|undefined,actor:string,connected:boolean){
    if(disposed) return;
    const reset=next?.epoch!==feed?.epoch||!!next?.saved!==!!feed?.saved;
    let refresh=reset||online!==connected;
    if(reset) clear();
    if(!connected&&job) job.cancelled=true;
    if(!online&&connected) status.textContent='';
    online=connected;self=actor;
    if(reset||next?.revision!==feed?.revision){
      const fresh=next?.messages.filter(m=>!byId.has(m.id))??[];
      if(panel&&fresh.some(m=>m.file&&m.taskId===panel?.taskId)) refresh=true;
      if(!offline&&!slot.getClientRects().length) unread+=fresh.filter(m=>!m.restored&&!mine(m)).length;
      if(next?.saved){
        // A feed update is only the recent tail. Keep the already fetched prefix.
        if(!messages.length) more=!!next.more;
        messages.push(...fresh);
      }else{
        messages=next?.messages??[];
        byId.clear();
      }
      for(const item of next?.messages??[]) byId.set(item.id,item);
      feed=next;

      draw(next?.saved?fresh:messages);badge();
    }
    if(next?.sync!==feed?.sync){feed=next;summary();}
    if(refresh) void refreshFiles();
    if(!slot.hidden&&unread&&slot.getClientRects().length){unread=0;badge();}
    controls();
  }
  return {
    update,attachments,
    dirty:()=>!!(job||text.value.trim()||file.files?.length),
    dispose(){disposed=true;clear();feed=undefined;toggle.onclick=null;toggle.remove();slot.remove();}
  };
}
