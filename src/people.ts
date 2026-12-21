import {confirm} from '@tauri-apps/plugin-dialog';
import {escapeHtml as e} from './domain.mjs';
import {queue} from './triage';
import type {Task} from './types';
import type {Workspace} from './workspace';
import './people.css';

export type PeopleOp={kind:'person_add'|'person_remove';name:string};

export function spaceSummary(tasks:Task[],workspace:Workspace){
  const people=workspace.people??[];
  const active=queue(tasks,workspace.triage);
  const intake=active.filter(row=>!row.fields).length;
  const urgent=active.filter(row=>row.group===0).length;
  const overdue=active.filter(row=>row.late).length;
  const preview=people.slice(0,3).map(e).join(' · ')+(people.length>3?' · +'+(people.length-3):'');
  return `<section class="space-summary" aria-label="Project space">
    <button type="button" data-space-link="people">
      <span><strong>Project members</strong> <b>${people.length}</b></span>
      <span>${preview||'View the team for this project'}</span>
    </button>
    <button type="button" data-space-link="triage">
      <span><strong>Triage</strong> <b>${active.length} active</b></span>
      <span>${intake} ${intake===1?'needs':'need'} triage · ${urgent} to escalate · ${overdue} overdue</span>
    </button>
  </section>`;
}

export function mountPeople(root:HTMLElement,people:string[],save?:(op:PeopleOp)=>Promise<void>){
  if(!root.querySelector('.space-members')){
    root.innerHTML=`<section class="space-members surface">
      <div><h2>Project members</h2>
        <p>Membership is for planning only. It doesn’t grant access or change work item assignments.</p>
      </div>
      ${save?`<form autocomplete="off"><label>Member name<input name="member" required maxlength="64" placeholder="Enter a full name"></label>
        <button class="primary" type="submit">Add member</button></form>`:
        '<p>Only the host can add or remove members.</p>'}
      <div role="alert"></div><div role="status"></div>
      <ul aria-label="Project members"></ul>
    </section>`;
  }
  const panel=root.querySelector<HTMLElement>('.space-members')!;
  const list=panel.querySelector('ul')!;
  const message=panel.querySelector<HTMLElement>('[role=alert]')!;
  list.innerHTML=people.map(name=>`<li><span class="person-icon" aria-hidden="true">${e(Array.from(name)[0]?.toUpperCase())}</span>
    <strong>${e(name)}</strong>${save?`<button type="button" data-person="${e(name)}" aria-label="Remove ${e(name)}">Remove</button>`:''}</li>`).join('')||
    '<li>No members have been added yet.</li>';
  if(!save)return;
  const form=panel.querySelector('form')!;
  const field=form.querySelector('input')!;
  async function change(op:PeopleOp){
    if(panel.getAttribute('aria-busy')==='true')return;
    message.textContent='';
    const status=panel.querySelector<HTMLElement>('[role=status]')!;
    status.textContent='';
    panel.setAttribute('aria-busy','true');
    field.readOnly=true;
    form.querySelector('button')!.disabled=true;
    try{
      if(op.kind==='person_remove'&&!await confirm(`Remove ${op.name} from this project? Existing work and Triage records will stay unchanged.`,
        {title:'Remove project member',kind:'warning'}))return;
      status.textContent='Saving…';
      await save!(op);
      status.textContent=op.kind==='person_add'?'Added '+op.name:'Removed '+op.name;
      if(op.kind==='person_add'){field.value='';field.focus();}
    }catch(error){status.textContent='';message.textContent=String(error);}
    finally{
      panel.removeAttribute('aria-busy');
      field.readOnly=false;
      form.querySelector('button')!.disabled=false;
    }
  }
  form.onsubmit=ev=>{
    ev.preventDefault();
    ev.stopPropagation();
    const name=field.value.trim();
    if(!name){message.textContent='Enter a member name.';return;}
    void change({kind:'person_add',name});
  };
  list.onclick=ev=>{
    ev.stopPropagation();
    const name=(ev.target as Element).closest('button')?.dataset.person;
    if(name)void change({kind:'person_remove',name});
  };
}

