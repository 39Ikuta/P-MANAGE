import {test} from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'


const bundle=await build({entryPoints:['src/workflow.ts'],bundle:true,write:false,platform:'node',format:'esm'})
const ui=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
const a={id:'a',title:'Sign <off>',notes:'Check journal',number:1,status:'doing',priority:'high',label_ids:[]}
const b={...a,id:'b',number:2,title:'Reconcile',priority:'medium',notes:''}
const board={people:['Ada','Jen'],reviewers:['Jen'],workflows:{a:{assignee:'Ada',blockers:['b'],reviewer:'Jen',state:'pending',reason:'',revision:4}}}

test('My work selects assignments independently of creator and supports combined note and priority filters',()=>{
 const f={scope:'mine',query:'journal',priority:'high'}
 assert.deepEqual(ui.visibleWork([a,b],board,'OPS','ada',f),[a])
 assert.deepEqual(ui.visibleWork([a,b],board,'OPS','Jen',f),[])
 assert.deepEqual(ui.visibleWork([a,b],board,'OPS','Ada',{...f,priority:'urgent'}),[])
 assert.deepEqual(ui.visibleWork([a,b],board,'OPS','Ada',{...f,query:'OPS-1'}),[a])
})

test('Blocked items clear when dependencies finish and linked tasks stay visible in both directions',()=>{
 const f={scope:'blocked',query:'',priority:''}
 assert.deepEqual(ui.visibleWork([a,b],board,'OPS','Ada',f),[a])
 assert.deepEqual(ui.visibleWork([a,{...b,status:'done'}],board,'OPS','Ada',f),[])
 assert.match(ui.links([a,b],board,'OPS',a),/OPS-2/)
 assert.match(ui.links([a,b],board,'OPS',b),/OPS-1/)
 assert.doesNotMatch(ui.links([a,b],board,'OPS',b),/<off>/)
})

test('Reviewer decision controls are limited to the assigned reviewer and guest cannot redirect requests',()=>{
 const panel=(me,manage)=>ui.editorHtml([a,b],board,'OPS',a,me,manage)
 assert.match(panel('Jen',false),/data-wf-approve/)
 assert.match(panel('Jen',false),/name="reviewer" disabled/)
 assert.doesNotMatch(panel('Ada',true),/data-wf-approve/)
 assert.match(panel('Ada',true),/name="blockers"/)
 assert.match(panel('Ada',true),/name="assignee"/)
 assert.match(panel('Jen',false),/type="password"/)
})

test('History puts the recorded editor, timestamp and escaped before/after values in each edit',()=>{
 const row=ui.historyHtml([{field:'title',actor:'Ada',at:1704067200000,old_value:'<a>',new_value:'<b>'}])
 assert.match(row,/Ada/)
 assert.match(row,/&lt;a&gt;.*&lt;b&gt;/)
 assert.match(row,/<time>/)
 assert.match(ui.historyHtml([{field:'created',at:1}]),/Unknown/)
})

test('Saved filters restore criteria and include new matches, isolated by project and guest context',()=>{
 const records=new Map()
 const store={getItem:k=>records.get(k),setItem:(k,v)=>records.set(k,v)}
 ui.saveFilter(store,'local:ops','High priority',{scope:'open',priority:'high',query:'journal'})
 const [f]=ui.savedFilters(store,'local:ops')
 assert.equal(f.name,'High priority')
 assert.deepEqual(ui.savedFilters(store,'guest:ops'),[])
 const later={...a,id:'later'}
 assert.deepEqual(ui.visibleWork([{...a,status:'done'},b,later],board,'OPS','Jen',f),[later])
})
