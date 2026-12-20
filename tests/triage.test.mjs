import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

test('Triage ranks critical and escalated items, open deadlines and outstanding reviews on a fixed local day', async () => {
  const bundle = await build({entryPoints:['src/triage.ts'],bundle:true,write:false,platform:'node',format:'esm',loader:{'.css':'empty'}});
  const { queue } = await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'));
  const work = (id, due_date, status='todo',priority='low')=>({id,number:id,status,due_date,priority});
  const ticket = (risk,stage,follow_up='')=>({revision:1,fields:{category:'control',risk,stage,follow_up}});
  const tasks=[
    work(1,null),work(2,null,'done'),work(3,'2027-03-02'),work(4,'2027-02-28'),
    work(5,'2027-03-01'),work(6,null,'done'),work(7,null),work(8,null),
    {...work(9,'2027-02-20'),archived_at:50}, work(10,'2027-03-01','todo','urgent'),
    work(11,'2027-02-21','done'),work(12,'2027-03-19')
  ];
  const records={2:ticket('high','review','2027-02-27'),3:ticket('critical','assigned'),
    6:ticket('high','reviewed'),7:ticket('low','escalated'),8:ticket('medium','assigned','2027-03-01'),
    12:ticket('high','assigned','2027-03-03')};
  const items=queue(tasks,records,'2027-03-01');
  assert.deepEqual(items.map(row=>row.task.id),[3,7,2,4,8,10,5,12,1]);
  assert.equal(items[2].reason,'Follow-up overdue');
  assert.equal(items[4].reason,'Follow-up today');
  const closed=queue(tasks,records,'2027-03-01','closed');
  assert.deepEqual(closed.map(row=>row.task.id),[6]);
  assert.equal(closed[0].reason,'Review complete');
  assert.equal(items.at(-1).reason,'Needs triage');
});
