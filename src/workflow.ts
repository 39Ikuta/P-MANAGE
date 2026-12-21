import { escapeHtml as e, matchesTask, localDay } from './domain.mjs'
import type { Task, Label, Module, Change } from './types'

export interface Workflow {
  assignee:string
  blockers:string[]
  reviewer:string
  state:'none'|'pending'|'approved'|'rejected'
  reason:string
  requester?:string
  revision:number
}
export interface WorkflowData {
  people?:string[]
  reviewers?:string[]
  workflows?:Record<string,Workflow>
}
const empty:Workflow={assignee:'',blockers:[],reviewer:'',state:'none',reason:'',revision:0}
const flow=(data:WorkflowData,id:string)=>data.workflows&&Object.hasOwn(data.workflows,id)?data.workflows[id]:empty
const same=(name:string,other:string)=>Boolean(name)&&name.toLowerCase()===other.toLowerCase()
export type Filters={scope:string;priority:string;query:string}

export function visibleWork(tasks:Task[],data:WorkflowData,key:string,me:string,f:Filters,labels:Label[]=[],modules:Module[]=[]){
  const done=finished(tasks)
  const today=new Date(),start=localDay(today)
  today.setDate(today.getDate()+(7-today.getDay())%7)
  const end=localDay(today)
  return tasks.filter(t=>{
    if(f.priority&&f.priority!==t.priority)return false
    if(f.scope==='mine'&&!same(flow(data,t.id).assignee,me))return false
    const w=flow(data,t.id)
    if(['open','late','week','unassigned'].includes(f.scope)&&done.has(t.id))return false
    if(f.scope==='unassigned'&&w.assignee)return false
    if(f.scope==='late'&&(!t.due_date||t.due_date>=start))return false
    if(f.scope==='week'&&(!t.due_date||t.due_date<start||t.due_date>end))return false
    if(f.scope==='review'&&(w.state!=='pending'||!same(w.reviewer,me)))return false
    if((f.scope==='rejected'||f.scope==='pending')&&w.state!==f.scope)return false
    if(f.scope==='blocked'&&!blocked(t,data,done))return false
    return matchesTask({...t,key:key+'-'+t.number},f.query,labels,modules)
  })
}

const finished=(tasks:Task[])=>new Set(tasks.filter(t=>t.status==='done').map(t=>t.id))
const blocked=(t:Task,data:WorkflowData,done:Set<string>)=>t.status!=='done'&&flow(data,t.id).blockers.some(id=>!done.has(id))

export function links(tasks:Task[],data:WorkflowData,key:string,t:Task){
  const dependency=flow(data,t.id).blockers
  const group=(name:string,items:Task[])=>items.length?`<div class="wf-links"><strong>${name}</strong>${items.map(item=>
    `<button type="button" data-wf-open="${e(item.id)}">${e(key)}-${item.number} · ${e(item.title)} · ${item.status==='done'?'Done':'Open'}</button>`).join('')}</div>`:''
  return group('Depends on',tasks.filter(o=>dependency.includes(o.id)))+
         group('Blocks',tasks.filter(o=>flow(data,o.id).blockers.includes(t.id)))
}

const states={none:'No approval required',pending:'Awaiting approval',approved:'Approved',rejected:'Changes requested'}
const options=(names:string[],selected:string,blank:string)=> (blank?`<option value="">${e(blank)}</option>`:'')+
  names.map(name=>`<option value="${e(name)}"${name===selected?' selected':''}>${e(name)}</option>`).join('')

export function editorHtml(tasks:Task[],data:WorkflowData,key:string,t:Task,me:string,manage:boolean){
  const w=flow(data,t.id),done=t.status==='done'
  const reviewers=[...new Set([...(w.reviewer?[w.reviewer]:[]),...(data.reviewers??[])])]
  const choices=tasks.filter(o=>o.id!==t.id)
  const canDecide=w.state==='pending'&&same(w.reviewer,me)&&!done
  return `<div class="wf-title"><strong>Assignment & approvals</strong></div>
    ${links(tasks,data,key,t)}
    <fieldset ${done?'disabled':''}>
      <label>Assignee<select name="assignee">${options(data.people??[],w.assignee,'Unassigned')}</select></label>
      ${!data.people?.length?'<small>Add members under People to assign work.</small>':''}
      <details><summary>Blocked by · ${w.blockers.length}</summary>
        <div class="wf-checks">${choices.map(o=>`<label><input type="checkbox" name="blockers" value="${e(o.id)}" ${w.blockers.includes(o.id)?'checked':''}><span>${e(key)}-${o.number} · ${e(o.title)}${o.status==='done'?' · Done':''}</span></label>`).join('')||'<small>No other items yet.</small>'}</div>
      </details>
      <label>Reviewer<select name="reviewer"${manage?'':' disabled'}>${options(reviewers,w.reviewer,w.reviewer?'':'No approval required')}</select></label>
      <small>${!manage?'The host manages approval requests.':!reviewers.length?'Enroll a reviewer in People before sharing.':'Select another member to request approval. Approval stays required once requested.'}</small>
      ${done?'<small>Reopen the item to change its workflow.</small>':`<button type="button" data-wf-save>${manage&&w.state==='rejected'?'Save and resubmit':'Save workflow'}</button>`}
    </fieldset>
    ${w.reviewer?`<p class="wf-state">${states[w.state]} · ${e(w.reviewer)}${w.requester?' · Requested by '+e(w.requester):''}</p>${w.reason?`<p>${e(w.reason)}</p>`:''}`:''}
    ${canDecide?`<fieldset class="wf-decision">
       <label>Decision reason<textarea name="reason" rows="2" maxlength="500"></textarea></label>
       <label>Reviewer password<input type="password" name="review_password" autocomplete="off" maxlength="128"></label>
       <div><button type="button" class="primary" data-wf-approve>Approve</button>
       <button type="button" data-wf-reject>Reject</button></div>
    </fieldset>`:''}
    <small role="status" class="wf-message"></small>
    <button type="button" data-wf-discard>Reset workflow draft</button>`
}

export function historyHtml(history:Change[]){
  return history.length?`<ol class="history">${history.map(c=>`<li><span class="history-dot"></span><div><strong>${e(c.field==='created'?'Work item created':c.field+' changed')}</strong>${c.field!=='created'?`<p><del>${e(c.old_value||'None')}</del> → ${e(c.new_value||'None')}</p>`:''}<span class="wf-actor">${e(c.actor||'Unknown')} · </span><time>${e(new Date(c.at).toLocaleString())}</time></div></li>`).join('')}</ol>`:'<p class="muted">No changes recorded.</p>'
}

type Saved=Filters&{name:string}
const key=(id:string)=>'p-manage-filters:'+id
export function savedFilters(storage:Storage,id:string):Saved[]{
  try{
    const views=JSON.parse(storage.getItem(key(id))||'[]')
    return views.filter((f:Saved)=>f&&[f.name,f.priority,f.query,f.scope].every(v=>typeof v==='string'))
  }catch{return []}
}
export function saveFilter(storage:Storage,id:string,name:string,filters?:Filters){
  const views=savedFilters(storage,id).filter(v=>v.name!==name)
  if(filters)views.push({...filters,name})
  storage.setItem(key(id),JSON.stringify(views))
}

const scopes=[['','All work'],['mine','Assigned to me'],['open','Open'],['unassigned','Unassigned'],['blocked','Blocked'],['pending','Awaiting approval'],['review','Review by me'],['rejected','Changes requested'],['week','Due this week'],['late','Overdue']]
export function mountFilters(node:HTMLElement,id:string,read:()=>Filters,apply:(filters:Filters)=>void){
  const f=read(),views=savedFilters(localStorage,id)
  const selected=views.find(v=>v.query===f.query&&v.priority===f.priority&&v.scope===f.scope)?.name??''
  node.innerHTML=`<select name="scope" aria-label="Work filter">${scopes.map(([k,label])=>`<option value="${k}" ${k===f.scope?'selected':''}>${label}</option>`).join('')}</select>
    <select name="saved" aria-label="Saved filters">${options(views.map(v=>v.name),selected,'Saved filters')}</select>
    <button type="button" data-wf-reset>Clear</button>
    <details><summary>Save filter</summary>
    <label>Filter name<input name="viewName" maxlength="48" value="${e(selected)}"></label>
    <button type="button" data-wf-store>Save on this PC</button>
    ${selected?'<button type="button" data-wf-remove>Delete saved filter</button>':''}
    <small role="status"></small></details>`
  const select=node.querySelector<HTMLSelectElement>('[name=scope]')!
  const saved=node.querySelector<HTMLSelectElement>('[name=saved]')!
  const save=(remove:boolean)=>{
    const name=remove?selected:node.querySelector<HTMLInputElement>('[name=viewName]')!.value.trim()
    const message=node.querySelector('small')!
    if(!name){message.textContent='Enter a filter name.';return}
    try{saveFilter(localStorage,id,name,remove?undefined:read())}
    catch{message.textContent='Unable to save on this PC.';return}
    mountFilters(node,id,read,apply)
  }
  node.querySelector<HTMLButtonElement>('[data-wf-store]')!.onclick=()=>save(false)
  const remove=node.querySelector<HTMLButtonElement>('[data-wf-remove]')
  if(remove)remove.onclick=()=>save(true)
  select.onchange=()=>apply({...read(),scope:select.value})
  const clear=()=>apply({query:'',priority:'',scope:''})
  node.querySelector<HTMLButtonElement>('[data-wf-reset]')!.onclick=clear
  saved.onchange=()=>{
    const v=views.find(item=>item.name===saved.value)
    if(v)apply(v);else clear()
  }
}

export type WorkflowOp=
 | {kind:'workflow';id:string;revision:number;assignee:string;reviewer:string;blockers:string[]}
 | {kind:'decision';id:string;revision:number;approve:boolean;reason:string;password:string}

export function mountEditor(root:HTMLElement,tasks:Task[],data:WorkflowData,key:string,t:Task,me:string,manage:boolean,
  save:(op:WorkflowOp)=>Promise<void>,open:(id:string)=>void,dirty:()=>boolean){
  const current=flow(data,t.id)
  root.tabIndex=-1
  const jump=document.createElement('button')
  jump.type='button';jump.className='wf-jump';jump.textContent='Assignee, blockers & approval ↓'
  jump.onclick=()=>{root.scrollIntoView({block:'start'});root.focus({preventScroll:true})}
  root.previousElementSibling?.before(jump)
  root.innerHTML=editorHtml(tasks,data,key,t,me,manage)
  const field=(name:string)=>root.querySelector<HTMLInputElement>(`[name="${name}"]`)!
  const msg=root.querySelector<HTMLElement>('.wf-message')!
  const taskForm=root.previousElementSibling
  taskForm?.addEventListener('submit',ev=>{
    if(!root.dataset.changed&&!root.hasAttribute('aria-busy'))return
    ev.preventDefault()
    ev.stopImmediatePropagation()
    msg.textContent='Save or reset the workflow draft before saving item details.'
    msg.scrollIntoView({block:'center'})
  },true)
  root.oninput=()=>{
    root.dataset.changed='true'
    const count=root.querySelectorAll('[name=blockers]:checked').length
    root.querySelector('summary')!.textContent='Blocked by · '+count
    msg.textContent='Save workflow separately from item details.'
  }
  root.onclick=async ev=>{
    const b=(ev.target as Element).closest('button')
    if(!b||root.hasAttribute('aria-busy'))return
    ev.stopPropagation()
    if(b.hasAttribute('data-wf-discard')){
      for(const input of root.querySelectorAll<HTMLInputElement>('input[type=checkbox]'))input.checked=input.defaultChecked
      field('assignee').value=current.assignee
      field('reviewer').value=current.reviewer
      if(field('reason')){field('reason').value='';field('review_password').value=''}
      root.querySelector('summary')!.textContent='Blocked by · '+current.blockers.length
      delete root.dataset.changed
      msg.textContent='Workflow draft reset.'
      return
    }
    if(dirty()){msg.textContent='Reset this workflow draft and save your work item changes first.';return}
    if(b.dataset.wfOpen){
      if(root.dataset.changed){msg.textContent='Save or discard workflow changes before opening another item.';return}
      open(b.dataset.wfOpen)
      return
    }
    const base={id:t.id,revision:current.revision}
    let op:WorkflowOp
    if(b.hasAttribute('data-wf-save')){
      const blockers=[...root.querySelectorAll<HTMLInputElement>('[name=blockers]:checked')].map(input=>input.value)
      const assignee=field('assignee').value,reviewer=field('reviewer').value
      if(reviewer&&same(assignee,reviewer)){msg.textContent='Select different people for assignment and review.';return}
      if(reviewer!==current.reviewer&&same(reviewer,me)){msg.textContent='Choose another person to review your work.';return}
      op={kind:'workflow',...base,assignee,reviewer,blockers}
    }else if(b.hasAttribute('data-wf-approve')||b.hasAttribute('data-wf-reject')){
      const password=field('review_password').value,reason=field('reason').value.trim()
      field('review_password').value=''
      if(!reason||!password){msg.textContent='Provide a decision reason and reviewer password.';return}
      op={kind:'decision',...base,approve:b.hasAttribute('data-wf-approve'),reason,password}
    }else return
    root.setAttribute('aria-busy','true')
    b.disabled=true
    msg.textContent='Saving…'
    try{
      await save(op)
      delete root.dataset.changed
      msg.textContent='Workflow saved'
    }catch(error){msg.textContent=String(error)}
    finally{
      if(op.kind==='decision')op.password=''
      root.removeAttribute('aria-busy')
      b.disabled=false
    }
  }
}

export function mountEnrollment(root:HTMLElement,data:WorkflowData,enroll:(name:string,password:string,previous:string)=>Promise<void>){
  root.querySelector('.wf-enroll')?.remove()
  const members=(data.people??[]).filter(name=>[...name].length<=32)
  if(!data.people?.length)return
  root.insertAdjacentHTML('beforeend',`<form class="wf-enroll surface" autocomplete="off">
    <h3>Approval reviewers</h3>
    <p>Give each reviewer a separate password before sharing. To decide, they must use the matching display name and password. These credentials stay on this host.</p>
    <small>Enrolled · ${e(data.reviewers?.join(', ')||'None')}</small>
    ${members.length?`<label>Reviewer<select name="review_name">${options(members,'','')}</select></label>
    <label hidden>Current password<input type="password" name="previous" autocomplete="off" maxlength="128"></label>
    <label>New reviewer password<input type="password" name="password" autocomplete="new-password" minlength="12" maxlength="128" required placeholder="12–128 characters"></label>
    <label>Confirm password<input type="password" name="confirm" autocomplete="new-password" minlength="12" maxlength="128" required></label>
    <button type="submit">Enroll reviewer</button>`:''}
    ${members.length!==data.people?.length?'<small>Reviewers need a display name of 32 characters or fewer.</small>':''}
    <small role="status"></small></form>`)
  if(!members.length)return
  const form=root.querySelector<HTMLFormElement>('.wf-enroll')!
  const field=(key:string)=>form.elements.namedItem(key) as HTMLInputElement
  const button=form.querySelector('button')!
  const status=form.querySelector('small[role]')!
  const reset=()=>{
    const has=data.reviewers?.includes(field('review_name').value)??false
    field('previous').parentElement!.hidden=!has
    field('previous').required=has
    for(const name of ['previous','password','confirm'])field(name).value=''
    button.textContent=has?'Change reviewer password':'Enroll reviewer'
    status.textContent=''
  }
  reset()
  field('review_name').onchange=reset
  form.onsubmit=async event=>{
    event.preventDefault()
    if(button.disabled)return
    const name=field('review_name').value,previous=field('previous').value,password=field('password').value
    const matches=password===field('confirm').value
    reset()
    if(!matches){status.textContent='Passwords do not match.';return}
    button.disabled=true
    try{await enroll(name,password,previous);status.textContent='Reviewer saved'}
    catch(error){status.textContent=String(error)}
    finally{button.disabled=false}
  }
}

export function badges(tasks:Task[],data:WorkflowData,t:Task){
  const w=flow(data,t.id)
  if(!w.assignee&&!w.reviewer&&!w.blockers.length)return ''
  const waiting=t.status!=='done'&&w.blockers.some(id=>!tasks.some(other=>other.id===id&&other.status==='done'))
  return `<span class="wf-badges">${w.assignee?`<span>Assigned · ${e(w.assignee)}</span>`:''}${waiting?'<span class="wf-warning">Blocked</span>':''}${w.reviewer?`<span>${states[w.state]} · ${e(w.reviewer)}</span>`:''}</span>`
}

export function workflowSummary(tasks:Task[],data:WorkflowData,key:string){
  const done=finished(tasks)
  const active=tasks.filter(t=>!done.has(t.id))
  const list=active.filter(t=>blocked(t,data,done)||['pending','rejected'].includes(flow(data,t.id).state))
  const assigned=active.filter(t=>flow(data,t.id).assignee)
  if(!list.length&&!assigned.length)return ''
  return `<section class="wf-overview surface"><h3>Open work</h3>
    <div>${assigned.length} assigned · ${active.length-assigned.length} unassigned · ${list.filter(t=>blocked(t,data,done)).length} blocked · ${list.filter(t=>flow(data,t.id).state==='pending').length} awaiting approval</div>
    ${list.length?`<details open><summary>Needs attention · ${list.length}</summary><div>${list.map(t=>
      `<button type="button" data-dashboard="${e(t.id)}"><span>${e(key)}-${t.number} · ${e(t.title)}</span>${badges(tasks,data,t)}</button>`).join('')}</div></details>`:''}</section>`
}
