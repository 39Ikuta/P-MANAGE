import { escapeHtml as e } from './domain.mjs';
import type { WorkflowData } from './workflow';
import type { Cycle, Task } from './types';
import './gantt.css';

// SQLite timestamps are Unix milliseconds, but deadlines are civil YYYY-MM-DD
// dates. Use UTC solely to count calendar days without daylight-saving offsets.
const dayMs = 86_400_000;
export function localIndex(ms:number|null):number|null {
  if(ms===null || !Number.isFinite(ms)) return null;
  const date=new Date(ms);
  if(!Number.isFinite(date.getTime())) return null;
  const day=new Date(0);
  day.setUTCFullYear(date.getFullYear(),date.getMonth(),date.getDate());
  return Number.isFinite(day.getTime())?day.getTime()/dayMs:null;
}

export function dueIndex(value:string|null):number|null {
  if(!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date=new Date(value+'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(value)
    ? date.getTime()/dayMs : null;
}

const short=new Intl.DateTimeFormat('en-GB',{day:'numeric',month:'short',timeZone:'UTC'});
export function dateLabel(day:number,year=false){
  const date=new Date(day*dayMs);
  return short.format(date)+(year?' '+date.getUTCFullYear():'');
}

export function gantt(tasks:Task[],cycles:Cycle[],key:string,data?:WorkflowData):string{
  const byId=new Map(tasks.map(t=>[t.id,t]))
  const today=localIndex(Date.now())!;
  const cycleNames=new Map(cycles.map(c=>[c.id,c.name]));
  const rows=tasks.filter(t=>t.archived_at==null).map(task=>{
    const created=localIndex(task.created_at), due=dueIndex(task.due_date);
    const done=task.status==='done';
    const finished=done?localIndex(task.completed_at):null;
    const state=done?'done':due!==null&&due<today?'overdue':'open';
    return {task,created,due,done,finished,state};
  });
  if(!rows.length) return '<section class="gantt"><h2>Gantt timeline</h2><p>Create a work item to start the timeline. Items without a cycle appear here too.</p></section>';

  // Seven evenly spaced markers leave room for labels at both edges. The
  // timeline width stays bounded even when imports span multiple years.
  let first=today,last=today;
  for(const row of rows){
    for(const d of [row.created,row.due,row.finished]){
      if(d!==null){first=Math.min(first,d);last=Math.max(last,d);}
    }
  }
  const step=Math.max(1,Math.ceil((last-first)/6));
  if(last-first<6) first-=Math.floor((6-(last-first))/2);
  const position=(day:number)=>100*((day-first)/step+.5)/7;
  const ticks=Array.from({length:7},(_,i)=>{
    const day=first+i*step;
    if(!Number.isFinite(new Date(day*dayMs).getTime())) return '<span></span>';
    return '<span>'+dateLabel(day)+'<small>'+new Date(day*dayMs).getUTCFullYear()+'</small></span>';
  }).join('');
  const year=new Date(first*dayMs).getUTCFullYear()!==new Date(last*dayMs).getUTCFullYear()
    || new Date(today*dayMs).getUTCFullYear()!==new Date(first*dayMs).getUTCFullYear();
  const doneCount=rows.filter(r=>r.done).length;
  const late=rows.filter(r=>r.state==='overdue').length;
  const span=(start:number,end:number,kind:string)=>
    '<i class="gt-'+kind+'" style="left:'+position(start)+'%;width:'+(position(end)-position(start))+'%"></i>';
  const items=rows.sort((a,b)=>(a.created??Infinity)-(b.created??Infinity)||a.task.number-b.task.number)
    .map(({task,created,due,done,finished,state})=>{
      const status=done?'Completed':state==='overdue'?'Overdue':task.status==='doing'?'In progress':task.status==='backlog'?'Backlog':'To do';
      const cycle=cycleNames.get(task.cycle_id??'')??'No cycle';
      const dates=[
        created===null?'Created date unknown':'Created '+dateLabel(created,year),
        due===null?'No due date':'Due '+dateLabel(due,year),
        done?(finished===null?'Finish date unknown':'Finished '+dateLabel(finished,year)):'',
      ].filter(Boolean).join(' · ');
      const variance=finished!==null && due!==null && finished!==due
        ? ' · '+Math.abs(finished-due)+(Math.abs(finished-due)===1?' day':' days')+(finished>due?' late':' early') : '';
      const depends=(data?.workflows?.[task.id]?.blockers??[]).map(id=>byId.get(id)).filter((t):t is Task=>Boolean(t))
      const waiting=!done&&depends.some(t=>t.status!=='done')
      const relation=depends.length?(waiting?'Blocked by ':'After ')+depends.filter(t=>!waiting||t.status!=='done').map(t=>key+'-'+t.number).join(', '):''
      const label=key+'-'+task.number+' '+task.title+' · '+cycle+' · '+status+' · '+dates+variance+(relation?' · '+relation:'');
      const end=done?finished:today;
      let bars='';
      if(created!==null){
        if(due!==null && due>=created) bars+=span(created,due,'plan');
        bars+=span(created,end===null?created:Math.max(created,end),'actual');
      }
      if(due!==null) bars+='<i class="gt-due" style="left:'+position(due)+'%"></i>';
      return '<button type="button" class="gt-row" data-gantt="'+e(task.id)+'" data-state="'+state+'" title="'+e(label)+'" aria-label="'+e(label)+'">'+
        '<span class="gt-name"><strong><small>'+e(key)+'-'+e(task.number)+'</small> '+e(task.title)+'</strong>'+
        '<span><b>'+status+'</b> · '+e(cycle)+'</span><span class="gt-dates">'+dates+variance+'</span>'+(relation?'<span class="'+(waiting?'wf-warning':'')+'">'+e(relation)+'</span>':'')+'</span>'+
        '<span class="gt-track" aria-hidden="true">'+bars+'</span></button>';
    }).join('');
  return '<section class="gantt" style="--today:'+position(today)+'%">'+
    '<div class="gt-heading"><h2>Gantt timeline</h2><span>'+doneCount+' of '+rows.length+' completed'+
    (late?' · <b>'+late+' overdue</b>':'')+'</span><progress value="'+doneCount+'" max="'+rows.length+'" aria-label="Work completed"></progress></div>'+
    '<div class="gt-key"><span>Elapsed</span><span>Completed</span><span>Overdue</span><span>Planned span</span><span>Due date</span></div>'+
    '<div class="gt-scroll" tabindex="0" role="region" aria-label="Timeline of all work items"><div class="gt-grid">'+
      '<div class="gt-axis"><strong>Work item</strong><div class="gt-track"><b>Today · '+dateLabel(today)+'</b>'+ticks+'</div></div>'+
      items+'</div></div></section>';
}
