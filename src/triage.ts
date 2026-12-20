import { escapeHtml as e, localDay } from './domain.mjs';
import './triage.css';
import type { Task } from './types';

interface Fields {
  category:string; risk:string; stage:string; owner:string; reviewer:string;
  reference:string; evidence:string; action:string; follow_up:string;
}
type Entry = {revision:number;fields:Fields};
export type Register = Record<string,Entry>;
export type TriageOp = Entry & {kind:'triage';id:string};

const risks = ['low','medium','high','critical'];
const priorities = ['none','low','medium','high','urgent'];

export function queue(tasks:Task[], records:Register={}, today=localDay(),view:'active'|'closed'='active'){
  return tasks.flatMap(task=>{
    const fields=Object.hasOwn(records,task.id)?records[task.id].fields:undefined;
    const done=task.status==='done';
    if(task.archived_at!=null || (done&&!fields)) return [];
    const closed=done&&fields?.stage==='reviewed';
    if(closed!==(view==='closed')) return [];
    const due=done?'':task.due_date||'';
    const follow=fields?.stage!=='reviewed'&&fields?.follow_up||'';
    const followFirst=!!follow&&(!due||follow<due);
    const date=followFirst?follow:due;
    const late=!!date&&date<today;
    const immediate=!closed&&(fields?.stage==='escalated'||fields?.risk==='critical');
    const group=immediate?0:late?1:date===today?2:3;
    const reason=closed?'Review complete':fields?.stage==='escalated'?'Escalated':immediate?'Critical risk':
      late?(followFirst?'Follow-up overdue':'Overdue'):date===today?(followFirst?'Follow-up today':'Due today'):
      done?'Review outstanding':!fields?'Needs triage':date?'Scheduled':'No deadline';
    return [{task,fields,group,reason,late,date:date||'9999-99-99',risk:risks.indexOf(fields?.risk||'')}];
  }).sort((a,b)=>a.group-b.group || b.risk-a.risk || a.date.localeCompare(b.date) ||
    priorities.indexOf(b.task.priority)-priorities.indexOf(a.task.priority) || a.task.number-b.task.number);
}

const categories = [
  ['plan','CorPlan','Strategic plan'],['kpi','CorPlan','KPI reporting'],['board','CorPlan','Board papers'],
  ['filing','Compliance','Regulatory submission'],['control','Compliance','Control check'],['finding','Compliance','Audit finding'],
  ['reconciliation','Finance','Reconciliation'],['liquidity','Finance','Liquidity monitoring'],['credit','Finance','Credit exception'],
];
const stages:Record<string,string>={assigned:'Assigned',review:'Awaiting review',escalated:'Escalated',reviewed:'Reviewed'};
const option=(id:string,label:string,value?:string)=>`<option value="${e(id)}" ${id===value?'selected':''}>${e(label)}</option>`;
type Save=(op:TriageOp)=>Promise<void>;

function editRecord(shared:boolean,task:Task,key:string,record:Entry|undefined,save:Save){
  const dialog=document.createElement('dialog');
  dialog.id='triage-dialog';
  dialog.className='dialog';
  if(shared)dialog.dataset.shared='';
  dialog.setAttribute('aria-labelledby','triage-title');
  const f=record?.fields;
  const input=(name:keyof Fields,label:string,hint:string,max=80)=>`<label>${label}
    <input name="${name}" value="${e(f?.[name])}" maxlength="${max}" placeholder="${hint}" ${name==='owner'?'required':''}></label>`;
  dialog.innerHTML=`<div class="eyebrow">${e(key)}-${task.number} · TRIAGE</div>
    <h2 id="triage-title">${e(task.title)}</h2>
    <form autocomplete="off">
      <label>Department and work type<select name="category" required>
        <option value="">Choose the work type</option>${categories.map(([id,dept,label])=>option(id,dept+' · '+label,f?.category)).join('')}
      </select></label>
      <div class="tr-pair">
        <label>Risk<select name="risk" required><option value="">Assess risk</option>${risks.map(r=>option(r,r[0].toUpperCase()+r.slice(1),f?.risk)).join('')}</select></label>
        <label>Stage<select name="stage">${Object.entries(stages).map(([v,label])=>option(v,label,f?.stage)).join('')}</select></label>
        ${input('owner','Owner','Responsible person',64)}
        ${input('reviewer','Reviewer','Separate checker',64)}
        ${input('reference','Internal reference','e.g. FIN-092')}
        ${input('evidence','Evidence reference','e.g. DOC-44')}
        <label>Follow-up date<input type="date" name="follow_up" value="${e(f?.follow_up)}"></label>
        <div class="tr-due">Work item due<strong>${e(task.due_date||'No deadline')}</strong></div>
      </div>
      ${input('action','Next action','What needs to happen next?',240)}
      <small>Everyone in this project can see these fields. Use reference codes only. Keep customer, account and transaction details out. Reviewed records a check, not a transaction approval.</small>
      <div role="alert"></div>
      <div class="dialog-actions"><button type="button">Cancel</button><button type="submit" class="primary">Save triage</button></div>
    </form>`;
  document.body.append(dialog);
  const form=dialog.querySelector('form')!;
  const alert=form.querySelector<HTMLElement>('[role=alert]')!;
  const submit=form.querySelector<HTMLButtonElement>('[type=submit]')!;
  const cancel=form.querySelector<HTMLButtonElement>('[type=button]')!;
  cancel.onclick=()=>dialog.close();
  dialog.onkeydown=ev=>ev.stopPropagation();
  dialog.oncancel=ev=>{if(submit.disabled) ev.preventDefault();};
  dialog.onclose=()=>dialog.remove();
  form.onsubmit=async event=>{
    event.preventDefault();
    if(submit.disabled)return;
    const d=new FormData(form);
    const val=(name:keyof Fields)=>String(d.get(name)??'').trim();
    const fields:Fields={owner:val('owner'),reviewer:val('reviewer'),category:val('category'),stage:val('stage'),
      risk:val('risk'),action:val('action'),follow_up:val('follow_up'),reference:val('reference'),evidence:val('evidence')};
    alert.textContent='';
    try{
      if(!fields.owner) throw Error('Enter a work owner.');
      if(fields.owner.toLowerCase()===fields.reviewer.toLowerCase()) throw Error('Choose a reviewer different from the owner.');
      if(['review','reviewed'].includes(fields.stage)&&!fields.reviewer) throw Error('Name the independent reviewer.');
      if(fields.stage==='reviewed'&&!fields.evidence) throw Error('Enter an evidence reference before marking reviewed.');
      submit.disabled=cancel.disabled=true;
      await save({kind:'triage',id:task.id,revision:record?.revision??0,fields});
      dialog.close();
    }catch(err){alert.textContent=err instanceof Error?err.message:String(err);}
    finally{submit.disabled=cancel.disabled=false;}
  };
  dialog.showModal();
}

export function mountTriage(root:HTMLElement,tasks:Task[],records:Register={},key:string,save:Save,open:(t:Task)=>void){
  type Row=ReturnType<typeof queue>[number];
  const filters=[
    ['All items',()=>true],
    ['Needs triage',(r:Row)=>!r.fields],
    ['Escalate now',(r:Row)=>r.group===0],
    ['Overdue',(r:Row)=>r.late],
    ['Review pending',(r:Row)=>r.fields?.stage==='review'||r.task.status==='done'],
    ['Missing follow-up',(r:Row)=>!!r.fields&&r.fields.stage!=='reviewed'&&(!r.fields.follow_up||!r.fields.action)]
  ] as const;
  if(!root.querySelector('.tr-filters')){
    root.innerHTML=`<div class="tr-filters">
      <input type="search" aria-label="Search triage" placeholder="Search title, key, person or reference">
      <select aria-label="Queue view"><option value="active">Active queue</option><option value="closed">Closed reviews</option></select>
      <select aria-label="Department"><option value="">All departments</option><option>CorPlan</option><option>Compliance</option><option>Finance</option></select>
    </div><div class="tr-stats" aria-label="Filter by attention needed"></div>
    <div class="tr-count" role="status"></div><div class="tr-list"></div>`;
  }
  const select=root.querySelector<HTMLSelectElement>('[aria-label=Department]')!;
  const view=root.querySelector<HTMLSelectElement>('[aria-label="Queue view"]')!;
  const search=root.querySelector('input')!;
  const stats=root.querySelector<HTMLElement>('.tr-stats')!;
  const list=root.querySelector<HTMLElement>('.tr-list')!;
  const category=(f?:Fields)=>categories.find(c=>c[0]===f?.category);
  function draw(){
    const closed=view.value==='closed';
    const items=queue(tasks,records,localDay(),closed?'closed':'active');
    stats.hidden=closed;
    const query=search.value.toLowerCase().trim();
    const scope=items.filter(({task,fields:f})=>(!select.value||select.value===category(f)?.[1])&&
      [key+'-'+task.number,task.title,f?.owner,f?.reviewer,f?.reference,f?.evidence,f?.action].join(' ').toLowerCase().includes(query));
    const selected=closed?0:Number(root.dataset.filter||0);
    stats.innerHTML=filters.map(([label,test],i)=>`<button type="button" aria-pressed="${i===selected}" data-filter="${i}">
      <strong>${scope.filter(test).length}</strong>${label}</button>`).join('');
    const visible=scope.filter(filters[selected][1]);
    root.querySelector('.tr-count')!.textContent=closed?visible.length+' closed · Completed items with a recorded review':`${visible.length} shown · Critical and escalated first, then overdue, today and upcoming · Sorted by risk within each group`;
    list.innerHTML=visible.map(({task:t,fields:f,reason,group,late})=>{
      const c=category(f);
      return `<article class="tr-item" data-group="${group}">
        <button class="tr-open" data-triage-open="${e(t.id)}">
          <span class="tr-main"><small>${e(key)}-${t.number} · ${c?e(c[1]+' / '+c[2]):'Intake'}${f?.reference?' · '+e(f.reference):''}</small>
            <strong>${e(t.title)}</strong><span>${e(f?.action|| (f?'No next action':'Assign an owner and assess risk'))}</span></span>
          <span><b class="tr-reason">${reason}</b><small>${f?e(f.risk)+' risk':'Unassessed'} · ${e(t.priority)} priority</small></span>
          <span><b>${e(f?.owner||'Unassigned')}</b><small>${f?e(stages[f.stage]):'No review set'}${f?.reviewer?' · '+e(f.reviewer):''}</small></span>
          <span class="tr-dates ${late?'tr-late':''}">${t.status==='done'?'Work completed':t.due_date?'Due '+e(t.due_date):'No due date'}
            <small>${f?.stage==='reviewed'?'Review complete':f?.follow_up?'Follow up '+e(f.follow_up):'No follow-up'}</small></span>
        </button>
        <button type="button" class="tr-task" data-triage-task="${e(t.id)}" aria-label="Open work item ${e(key)}-${t.number}">Open item</button>
      </article>`;
    }).join('')||`<p class="surface">${items.length?'No matches. Check the department, search or attention filter.':closed?'No closed reviews yet.':'No work waiting. New open work items appear here automatically.'}</p>`;
  }
  search.oninput=select.onchange=view.onchange=draw;
  stats.onclick=ev=>{
    const button=(ev.target as Element).closest('button');
    if(button){root.dataset.filter=button.dataset.filter;draw();stats.querySelector<HTMLButtonElement>('[aria-pressed=true]')?.focus();}
  };
  list.onclick=ev=>{
    const button=(ev.target as Element).closest('button');
    if(!button)return;
    const {triageOpen,triageTask}=button.dataset;
    const t=tasks.find(t=>t.id===(triageOpen??triageTask));
    if(!t)return;
    if(triageTask) open(t);
    else editRecord(root.id==='tg-board',t,key,Object.hasOwn(records,t.id)?records[t.id]:undefined,save);
  };
  draw();
}

