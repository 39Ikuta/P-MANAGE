import { escapeHtml as e } from './domain.mjs';
import { dateLabel, dueIndex, localIndex } from './gantt';
import type { Lane, Module, Task } from './types';
import './dashboard.css';

type Projection = {
  state:'empty'|'complete'|'insufficient'|'forecast';
  total:number; completed:number; open:number;
  windowDays:number; recent:number; rate:number;
  days:number|null; finish:string|null;
};

// A reopened task has no current completion. Ignore invalid or contradictory
// timestamps when measuring pace, while retaining the current status totals.
function completion(t:Task,today:number):number|null{
  if(t.status!=='done'||t.completed_at===null||t.completed_at<t.created_at) return null;
  const d=localIndex(t.completed_at);
  return d!==null && d<=today && localIndex(t.created_at)!==null ? d : null;
}

export function projection(tasks:Task[],today=new Date()):Projection{
  const active=tasks.filter(t=>t.archived_at==null);
  const total=active.length, completed=active.filter(t=>t.status==='done').length, open=total-completed;
  const summary:Projection={
    state:!total?'empty':!open?'complete':'insufficient',
    total,completed,open,windowDays:0,recent:0,rate:0,days:null,finish:null,
  };
  const end=localIndex(today.getTime());
  if(!total || end===null) return summary;
  // No independent start timestamp is available for a shared project.
  // First visible creation is the start of measurable exposure, inclusive.
  let start=end+1;
  for(const task of active){
    const created=localIndex(task.created_at);
    if(created!==null && created<=end) start=Math.min(start,created);
  }
  if(start>end) return summary;
  start=Math.max(start,end-27);
  summary.windowDays=end-start+1;
  for(const t of active){
    const done=completion(t,end);
    if(done!==null && done>=start) summary.recent++;
  }
  summary.rate=summary.recent/summary.windowDays;
  if(!open || summary.windowDays<7 || summary.recent<3) return summary;
  // Use exact counts for the ceiling, never a rounded display rate.
  const days=Math.ceil(open*summary.windowDays/summary.recent);
  const finish=new Date((end+days)*86_400_000);
  if(!Number.isFinite(finish.getTime()) || finish.getUTCFullYear()>9999 || finish.getUTCFullYear()<1) return summary;
  return {...summary,state:'forecast',days,finish:finish.toISOString().slice(0,10)};
}

const percent=(done:number,total:number)=>total===0?0:Math.round(100*done/total);

function outlook(p:Projection,day:number):string{
  if(p.state==='empty') return '<strong>No work yet</strong><p>Add work items to track the project’s pace.</p>';
  if(p.state==='complete') return '<strong>All work completed</strong><p>There are no open items to forecast.</p>';
  const observation=p.windowDays
    ? p.recent+' completed in '+p.windowDays+(p.windowDays===1?' day':' days')+' · '+p.rate.toFixed(2)+'/day'
    : 'No valid creation dates yet';
  const period=p.windowDays?'<small>'+dateLabel(day-p.windowDays+1,true)+' – '+dateLabel(day,true)+'</small>':'';
  if(p.state==='insufficient') return '<strong>Insufficient data</strong><p>'+observation+'</p>'+period+
    '<p>Needs at least 7 days of work history and 3 dated completions in the last 28 days.</p>';
  return '<strong>'+dateLabel(dueIndex(p.finish)!,true)+'</strong><p>'+p.days+(p.days===1?' day':' days')+
    ' remaining at this pace</p><p>'+observation+'</p>'+period+
    '<p>Estimate assumes unchanged scope and pace.</p>';
}

function recentChart(tasks:Task[],today:number){
  const counts=[0,0,0,0];
  for(const t of tasks){
    const day=completion(t,today);
    if(day!==null && day>=today-27) counts[Math.floor((day-today+27)/7)]++;
  }
  const peak=Math.max(1,...counts);
  return '<div class="db-weeks">'+counts.map((n,i)=>{
    const start=today-27+i*7;
    const period=dateLabel(start)+' – '+dateLabel(start+6);
    return '<div><span class="db-column"><i style="height:'+n/peak*100+'%"></i><b>'+n+'</b></span>'+
      '<span>'+period+'</span></div>';
  }).join('')+'</div><p class="db-caption">'+
    (counts.some(Boolean)?'Completed items per 7 days, through today.':'No recorded completions in the last 28 days.')+'</p>';
}

export function dashboard(tasks:Task[],modules:Module[],lanes:Lane[],key:string):string{
  const active=tasks.filter(t=>t.archived_at==null);
  const now=new Date(),today=localIndex(now.getTime())!;
  const p=projection(active,now);
  const attention=active.flatMap(t=>{
    const due=dueIndex(t.due_date);
    return t.status==='done'||due===null||due>=today+7?[]:[{task:t,due}];
  }).sort((a,b)=>a.due-b.due||a.task.number-b.task.number);
  const overdue=attention.filter(t=>t.due<today).length;
  const doing=active.filter(t=>t.status==='doing').length;
  const pct=percent(p.completed,p.total);
  const metrics=[
    ['Total work items',p.total],['Open',p.open],['In progress',doing],['Completed',p.completed],
    ['Overdue',overdue],['Due in 7 days',attention.length-overdue],
  ].map(([label,n])=>'<div><dt>'+label+'</dt><dd>'+n+'</dd></div>').join('');

  const backlog=active.filter(t=>t.status==='backlog').length;
  const counts=[backlog,p.open-backlog-doing,doing,p.completed];
  let offset=0;
  const stops=counts.map((n,i)=>{
    const first=offset;
    offset+=p.total?n/p.total*100:0;
    return 'var(--db-s'+i+') '+first+'% '+offset+'%';
  });
  const status=['Backlog','To do','In progress','Completed'].map((label,i)=>
    '<li><i style="background:var(--db-s'+i+')"></i>'+label+'<strong>'+counts[i]+'</strong></li>').join('');
  const groups=new Map(modules.map(m=>[m.id,{name:m.name,done:0,total:0}]));
  const none={name:'No module',done:0,total:0};
  for(const t of active){
    const group=t.module_id?groups.get(t.module_id)??none:none;
    group.total++;
    if(t.status==='done') group.done++;
  }
  const progress=[...groups.values(),none].filter(m=>m.total||m!==none).map(m=>{
    const ratio=percent(m.done,m.total);
    return '<div class="db-module"><span>'+e(m.name)+'</span><b>'+
      (m.total?m.done+' / '+m.total+' · '+ratio+'%':'No items')+'</b>'+
      '<span class="db-meter" aria-hidden="true"><i style="width:'+ratio+'%"></i></span></div>';
  }).join('');
  const laneNames=new Map(lanes.map(l=>[l.id,l.name]));
  const deadlines=attention.map(({task:t,due})=>{
    const timing=due<today?'Overdue':due===today?'Due today':due===today+1?'Tomorrow':'Upcoming';
    const deadline=dateLabel(due,new Date(due*86_400_000).getUTCFullYear()!==now.getFullYear());
    const who=key+'-'+t.number+' · '+(laneNames.get(t.lane_id)??'Open');
    return '<button type="button" data-dashboard="'+e(t.id)+'" data-late="'+(due<today)+'" title="'+e(t.title)+'">'+
      '<span><strong>'+e(t.title)+'</strong><small>'+e(who)+'</small></span>'+
      '<span><b>'+timing+'</b><small>'+deadline+'</small></span></button>';
  }).join('');

  return '<section class="dashboard" aria-label="Project health">'+
    '<dl class="db-metrics">'+metrics+'</dl>'+
    '<div class="db-panels">'+
    '<section class="db-panel db-status"><h2>Work by status</h2>'+
      '<div class="db-breakdown"><div class="db-ring" style="background:'+(p.total?'conic-gradient('+stops.join(',')+')':'var(--line)')+'">'+
      '<span><strong>'+pct+'%</strong>'+(p.total?'completed':'No items')+'</span></div>'+
      '<ul>'+status+'</ul></div></section>'+
    '<section class="db-panel db-trend"><h2>Recent completions</h2>'+recentChart(active,today)+'</section>'+
    '<section class="db-panel db-outlook" data-projection="'+p.state+'"><h2>Finish forecast</h2>'+outlook(p,today)+'</section>'+
    '</div><div class="db-detail">'+
    '<section class="db-panel"><h2>Upcoming deadlines</h2><p class="db-caption">Overdue, today and the next six days</p>'+
      '<div class="db-list">'+(deadlines||'<p>No open items due in this period.</p>')+'</div></section>'+
    '<section class="db-panel"><h2>Completion by module</h2><p class="db-caption">Completed items out of total work</p>'+
      '<div class="db-list">'+(progress||'<p>No work items to group yet.</p>')+'</div></section>'+
    '</div></section>';
}
