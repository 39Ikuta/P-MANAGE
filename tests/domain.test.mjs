import test from 'node:test';
import assert from 'node:assert/strict';
import { escapeHtml, matchesTask, localDay, dueState } from '../src/domain.mjs';
test('user text cannot become markup in titles, notes or attributes',()=>{
 assert.equal(escapeHtml('<img src=x onerror="alert(1)"> & \'x\''),'&lt;img src=x onerror=&quot;alert(1)&quot;&gt; &amp; &#39;x&#39;');
});
test('filter matches words in any order across Filipino titles, labels, modules and ID',()=>{
 const task={title:'Pagpaplano ng opisina',notes:'Quarterly review',key:'OFF',number:12,label_ids:['l'],module_id:'m'};
 const labels=[{id:'l',name:'Urgent'}],modules=[{id:'m',name:'Operations'}];
 assert.ok(matchesTask(task,'opisina urgent OFF',labels,modules));
 assert.ok(matchesTask(task,'operations pagpaplano',labels,modules));
 assert.ok(!matchesTask(task,'opisina missing',labels,modules));
});
test('due today is not overdue; completed work is never overdue',()=>{
 assert.equal(dueState({status:'todo',due_date:'2026-12-08'},'2026-12-09'),'overdue');
 assert.equal(dueState({status:'todo',due_date:'2026-12-09'},'2026-12-09'),'');
 assert.equal(dueState({status:'done',due_date:'2026-12-08'},'2026-12-09'),'');
});
test('calendar day uses local calendar components rather than UTC conversion',()=>{
 assert.equal(localDay(new Date(2026,11,9,0,5)),'2026-12-09');
});
