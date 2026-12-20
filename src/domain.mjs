export const escapeHtml = (text) => String(text ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
export function localDay(date = new Date()) { return `${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}-${String(date.getDate()).padStart(2,'0')}`; }
export function matchesTask(task, query, labels = [], modules = []) {
  const text = [task.title,task.notes,task.key,task.number,...labels.filter(l=>task.label_ids.includes(l.id)).map(l=>l.name),...modules.filter(m=>m.id===task.module_id).map(m=>m.name)].join(' ').toLocaleLowerCase();
  return query.toLocaleLowerCase().split(/\s+/).filter(Boolean).every(word=>text.includes(word));
}
export function dueState(task, today=localDay()) { return task.status !== 'done' && task.due_date && task.due_date < today ? 'overdue' : ''; }
