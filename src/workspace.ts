import { confirm } from '@tauri-apps/plugin-dialog';
import { escapeHtml as e } from './domain.mjs';
import './workspace.css';
import type { WorkflowData } from './workflow';

export interface WorkspaceNote {
  id:string; body:string; revision:number; author:string; updated_by:string; updated_at:number;
}
export interface WorkspaceEvent { actor:string; at:number; action:string; task_id?:string|null }
export interface Workspace extends WorkflowData {
  people?:string[];
  notes:WorkspaceNote[];
  events:WorkspaceEvent[];
  creators:Record<string,string>;
}
export type NoteOp =
  | {kind:'note_add'; body:string}
  | {kind:'note_edit'; id:string; revision:number; body:string}
  | {kind:'note_delete'; id:string; revision:number};

const time=(ms:number)=>e(new Date(ms).toLocaleString(undefined,{dateStyle:'medium',timeStyle:'short'}));
const author=(name?:string)=>e(name||'Unknown');

// Keep the composer mounted when the live snapshot changes. Never send unsaved text.
export function mountWorkspace(root:HTMLElement,initial:Workspace,save:(op:NoteOp)=>Promise<void>,openTask?:(id:string)=>void){
  let data=initial, editing:WorkspaceNote|undefined;
  let tab:'notes'|'activity'|null=null, busy=false, disabled=false;
  root.classList.add('ws-panel');
  root.innerHTML=`
    <div class="ws-header">
      <button type="button" data-ws="notes" aria-expanded="false">Notes <span data-count></span></button>
      <button type="button" data-ws="activity" aria-expanded="false">Activity</button>
      <span class="ws-summary"></span>
    </div>
    <div class="ws-notes" hidden>
      <div class="ws-composer">
        <label>Workspace note<textarea name="workspace_note" rows="3" placeholder="Decisions, reminders or next steps…" maxlength="65536" autocomplete="off"></textarea></label>
        <div class="ws-actions">
          <button type="button" data-ws="cancel">Cancel</button>
          <button type="button" data-ws="save" class="primary">Add note</button>
        </div>
      </div>
      <div class="ws-conflict" role="status"></div>
      <div class="ws-feedback" role="alert"></div>
      <div class="ws-items" aria-label="Workspace notes"></div>
    </div>
    <div class="ws-log" aria-label="Recent activity" hidden></div>`;
  const field=root.querySelector('textarea')!;
  const get=(selector:string)=>root.querySelector<HTMLElement>(selector)!;
  const feedback=get('.ws-feedback'), conflict=get('.ws-conflict');
  const button=(key:string)=>root.querySelector<HTMLButtonElement>(`[data-ws="${key}"]`)!;
  const dirty=()=>field.value!==(editing?.body??'');
  const latest=()=>data.notes.find(n=>n.id===editing?.id);
  const stale=()=>!!editing&&latest()?.revision!==editing.revision;

  function controls(){
    field.readOnly=busy;
    button('save').disabled=disabled||busy||stale()||!dirty()||!field.value.trim();
    button('save').textContent=busy?'Saving…':editing?'Save changes':'Add note';
    button('cancel').hidden=!editing&&!dirty();
    for(const b of root.querySelectorAll<HTMLButtonElement>('[data-ws=edit],[data-ws=delete],[data-ws=cancel]')){
      b.disabled=busy||(disabled&&b.dataset.ws==='delete');
    }
  }
  function compare(){
    const newer=latest();
    conflict.innerHTML=!stale()?'':newer?`
      <strong>This note changed. Your draft is above.</strong>
      <p>${e(newer.body)}</p>
      <button type="button" data-ws="latest">Use latest</button>
      <button type="button" data-ws="review">Review my draft</button>`:
      `This note was deleted. <button type="button" data-ws="copy">Keep as a new note</button>`;
    controls();
  }
  function compose(note?:WorkspaceNote,text=note?.body??''){
    editing=note;
    field.value=text;
    feedback.textContent='';
    compare();
  }
  function draw(){
    get('[data-count]').textContent=String(data.notes.length);
    const recent=data.events[0];
    get('.ws-summary').textContent=recent?`${recent.actor||'Unknown'} ${recent.action}`:'';
    get('.ws-items').innerHTML=data.notes.map(n=>`<article class="ws-note" data-note="${e(n.id)}">
      <div class="ws-byline"><strong>${author(n.author)}</strong>
        ${n.revision>1?' · Edited by '+author(n.updated_by):''}
        <time>${time(n.updated_at)}</time>
        <button type="button" data-ws="edit">Edit</button>
        <button type="button" data-ws="delete">Delete</button>
      </div>
      <p>${e(n.body)}</p></article>`).join('')||'<div class="ws-empty">No notes yet.</div>';
    get('.ws-log').innerHTML=data.events.map(ev=>`<div class="ws-event">
      <span><strong>${author(ev.actor)}</strong> ${e(ev.action)}${openTask&&ev.task_id?` <button type="button" data-ws="open" data-related="${e(ev.task_id)}">View item</button>`:''} </span><time>${time(ev.at)}</time>
    </div>`).join('')||'<div class="ws-empty">No activity yet.</div>';
    compare();
  }
  async function write(op:NoteOp){
    if(disabled||busy) return;
    busy=true;
    feedback.textContent='';
    controls();
    try{
      await save(op);
      if(op.kind!=='note_delete'||op.id===editing?.id) compose();
    }catch(err){
      feedback.textContent=String(err);
    }finally{
      busy=false;compare();
    }
  }
  field.oninput=controls;
  root.onclick=async ev=>{
    const trigger=(ev.target as Element).closest<HTMLElement>('[data-ws]');
    if(!trigger||busy) return;
    const action=trigger.dataset.ws;
    const note=data.notes.find(n=>n.id===trigger.closest<HTMLElement>('[data-note]')?.dataset.note);
    switch(action){
      case 'open':if(trigger.dataset.related)openTask?.(trigger.dataset.related);break;
      case 'notes':case 'activity':
        tab=tab===action?null:action;
        get('.ws-notes').hidden=tab!=='notes';
        get('.ws-log').hidden=tab!=='activity';
        for(const name of ['activity','notes']) button(name).setAttribute('aria-expanded',String(tab===name));
        break;
      case 'save': {
        if(stale()||!dirty()||!field.value.trim()) return;
        const body=field.value;
        await write(editing?{kind:'note_edit',id:editing.id,revision:editing.revision,body}:{kind:'note_add',body});
        break;
      }
      case 'delete':
        if(note&&await confirm(editing?.id===note.id&&dirty()?'Delete this note and discard your draft?':'Delete this workspace note?',{title:'Delete note',kind:'warning'})){
          await write({kind:'note_delete',id:note.id,revision:note.revision});
        }
        break;
      case 'edit':case 'cancel':
        if(dirty()&&!await confirm('Discard your unsaved note?',{title:'Workspace notes',kind:'warning'})) return;
        compose(note);field.focus();break;
      case 'latest':compose(latest());field.focus();break;
      case 'review':case 'copy':compose(latest(),field.value);field.focus();break;
    }
  };
  draw();
  return {
    dirty,
    update(next:Workspace,paused=false){
      const changed=data!==next;
      data=next;disabled=paused;
      if(changed) draw();else controls();
    }
  };
}
