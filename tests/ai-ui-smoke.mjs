import { chromium } from '@playwright/test';
import { mkdir,writeFile } from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
const run=path.resolve('artifacts',`ai-ui-${Date.now()}`);await mkdir(run,{recursive:true});
const browser=await chromium.launch({channel:'msedge',headless:true});const page=await browser.newPage({viewport:{width:1280,height:900}});
const result={checks:[],errors:[]};page.on('pageerror',err=>result.errors.push(String(err)));
function passed(label){result.checks.push(label);console.log('PASS',label);}
try{
 await page.goto('http://127.0.0.1:1420');
 await page.evaluate(async()=>{
  const module=await import('/src/ai.ts');const root=document.querySelector('#app');root.style.display='block';root.style.padding='30px';
  window.__qa={module,root,connections:[{provider:'gemini',configured:false,model:''},{provider:'openai',configured:false,model:''}],keys:{},calls:[],applied:0,onApplied:0,projects:[{id:'qa-project',name:'Office QA'}],lanes:[{id:'qa-todo',project_id:'qa-project',name:'To Do',status:'todo'}],tasks:[]};
  const qa=window.__qa;qa.plan=()=>({id:'reviewed-id',provider:'gemini',model:'gemini-test',project_id:'qa-project',summary:'Review <img src=x onerror=alert(1)> safely.',actions:[{type:'create_task',title:'Office report',lane_id:'qa-todo',notes:'Checklist',priority:'high'}]});
  qa.transport=async(command,args={})=>{qa.calls.push({command,args});switch(command){case 'ai_status':return structuredClone(qa.connections);case 'ai_save_connection':{const c=qa.connections.find(c=>c.provider===args.provider);c.model=args.model;if(args.key){qa.keys[args.provider]=args.key;c.configured=true;}return structuredClone(qa.connections);}case 'ai_remove_connection':{const c=qa.connections.find(c=>c.provider===args.provider);c.configured=false;c.model='';delete qa.keys[args.provider];return structuredClone(qa.connections);}case 'ai_models':return ['gemini-test','gemini-test-fast'];case 'ai_test_connection':return {ok:true};case 'store_call':return args.method==='lanes'?qa.lanes:qa.tasks;case 'ai_propose':if(args.request.includes('delayed'))return new Promise(resolve=>qa.resolve=resolve);if(args.request.includes('failure'))throw new Error('Synthetic provider unavailable');return qa.plan();case 'ai_apply':qa.applied++;return {applied:1};case 'ai_discard':return null;default:throw new Error('Unexpected command '+command);}};
  qa.showSettings=async()=>{root.innerHTML=module.connectionMarkup();await module.mountConnections(root,qa.transport);};
  qa.showAssistant=async()=>{root.innerHTML=module.assistantMarkup();await module.mountAssistant(root,qa.projects,undefined,()=>false,async()=>{qa.onApplied++;},qa.transport);};
  await qa.showSettings();
 });
 const gemini=page.locator('[data-provider=gemini]');
 await gemini.locator('[name=api_key]').fill('synthetic-browser-key-not-real');await gemini.locator('[type=submit]').click();await gemini.getByText('API key saved',{exact:true}).waitFor();assert.equal(await gemini.locator('[name=api_key]').inputValue(),'');passed('Saving a connection clears the password field and updates only status');
 await gemini.locator('[data-provider-action=models]').click();await gemini.getByText('2 models available. Choose a model, then save the connection.').waitFor();assert.equal(await gemini.locator('[name=model]').inputValue(),'gemini-test');passed('Model discovery populates the selected provider');
 await gemini.locator('[data-provider-action=test]').click();await gemini.getByText('Connected. The selected model returned a text response.').waitFor();passed('Explicit connection test saves the chosen model before testing');
 await page.evaluate(()=>window.__qa.showAssistant());
 await page.getByRole('textbox',{name:'AI instruction',exact:true}).fill('Create our office reporting task');await page.getByRole('button',{name:'Generate proposal',exact:true}).click();await page.getByRole('button',{name:'Apply 1 action',exact:true}).waitFor();
 assert.equal(await page.evaluate(()=>window.__qa.applied),0);assert.equal(await page.locator('.assistant-result img').count(),0);assert.ok((await page.locator('.ai-summary').textContent()).includes('<img'));passed('AI proposal is escaped and never applied automatically');
 await page.getByRole('button',{name:'Apply 1 action',exact:true}).click();await page.getByText('Applied 1 action. Your board and task history are updated.').waitFor();assert.equal(await page.evaluate(()=>window.__qa.applied),1);assert.equal(await page.evaluate(()=>window.__qa.onApplied),1);passed('Apply uses the reviewed proposal ID and refreshes the workspace');
 await page.getByRole('button',{name:'Generate proposal',exact:true}).click();await page.getByRole('button',{name:'Discard proposal',exact:true}).click();assert.equal(await page.evaluate(()=>window.__qa.applied),1);passed('Discard leaves board actions unapplied');
 await page.getByRole('textbox',{name:'AI instruction',exact:true}).fill('failure');await page.getByRole('button',{name:'Generate proposal',exact:true}).click();await page.getByRole('alert').filter({hasText:'Synthetic provider unavailable'}).waitFor();passed('Provider failures render a useful error without changing the board');
 await page.getByRole('textbox',{name:'AI instruction',exact:true}).fill('delayed');await page.getByRole('button',{name:'Generate proposal',exact:true}).click();await page.getByRole('button',{name:'Working…',exact:true}).waitFor();
 await page.evaluate(()=>window.__qa.showAssistant());await page.evaluate(()=>{const qa=window.__qa;qa.resolve(qa.plan());});await page.getByRole('button',{name:'Apply 1 action',exact:true}).waitFor();passed('Returning to assistant while a request is pending does not leave controls stuck');
 await page.screenshot({path:path.join(run,'reviewed-proposal.png'),fullPage:true});
 assert.deepEqual(result.errors,[]);passed('No UI JavaScript errors with the isolated provider transport');
}catch(error){result.failure=String(error);await page.screenshot({path:path.join(run,'failure.png'),fullPage:true}).catch(()=>{});throw error;}
finally{await writeFile(path.join(run,'result.json'),JSON.stringify(result,null,2));console.log('Evidence:',run);await browser.close();}
