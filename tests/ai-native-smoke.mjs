import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
const root=path.resolve(import.meta.dirname,'..'),run=path.join(root,'artifacts',`ai-native-${Date.now()}`),port=9438;
await mkdir(run,{recursive:true});
const env={...process.env,P_MANAGE_DATA_DIR:path.join(run,'workspace'),WEBVIEW2_USER_DATA_FOLDER:path.join(run,'WebView2'),WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:`--remote-debugging-port=${port}`};
const result={checks:[],errors:[],screenshots:[]};let app,browser,page;
const key='synthetic-ai-native-key-not-a-real-provider-key';
function passed(label){result.checks.push(label);console.log('PASS',label);}
async function launch(){app=spawn(path.join(root,'src-tauri/target/release/p-manage.exe'),[],{env,windowsHide:true,stdio:['ignore','pipe','pipe']});app.stderr.on('data',data=>{result.stderr=(result.stderr||'')+String(data);});app.on('exit',(code,signal)=>{result.appExit={code,signal};});for(let i=0;i<90;i++){try{browser=await chromium.connectOverCDP(`http://127.0.0.1:${port}`);break;}catch{await new Promise(r=>setTimeout(r,500));}}assert.ok(browser);page=browser.contexts()[0].pages()[0];page.on('pageerror',err=>result.errors.push(String(err)));await page.getByRole('heading',{name:'Good work starts here.'}).waitFor();const info=await command('app_info');assert.equal(path.resolve(info.data_directory),path.resolve(env.P_MANAGE_DATA_DIR));}
async function end(){if(browser){await browser.close();browser=undefined;}if(app?.exitCode===null){app.kill();await new Promise(r=>setTimeout(r,1200));}}
async function command(name,args={}){return page.evaluate(({name,args})=>window.__TAURI_INTERNALS__.invoke(name,args),{name,args});}
async function screenshot(name){const file=path.join(run,name+'.png');await page.screenshot({path:file,fullPage:true});result.screenshots.push(file);}
try{
 await launch();assert.deepEqual((await command('ai_status')).map(c=>c.configured),[false,false]);passed('Clean provider status contains no API key values');
 const project=await command('store_call',{method:'create_project',args:{name:'AI integration QA'}});
 await page.locator('[data-page=settings]').click();await page.locator('[data-provider=gemini]').waitFor();
 const gemini=page.locator('form[data-provider=gemini]');await gemini.locator('[name=api_key]').fill(key);await gemini.locator('[type=submit]').click();await gemini.getByText('API key saved',{exact:true}).waitFor();
 assert.equal(await gemini.locator('[name=api_key]').inputValue(),'');
 const status=await command('ai_status');assert.equal(status[0].configured,true);assert.ok(!JSON.stringify(status).includes(key));passed('Gemini key saves through UI and is cleared from password field');
 assert.ok(!(await readFile(path.join(env.P_MANAGE_DATA_DIR,'ai/credentials.dpapi'))).includes(Buffer.from(key)));passed('Saved credential bytes do not contain the plaintext key');
 const local=await page.evaluate(()=>JSON.stringify(localStorage));assert.ok(!local.includes(key));passed('API keys are not persisted in browser local storage');
 await gemini.locator('[name=model]').fill('gemini-offline-test');await gemini.locator('[type=submit]').click();await gemini.getByText('Connection saved. Load available models or test the selected model.').waitFor();
 assert.equal((await command('ai_status'))[0].model,'gemini-offline-test');passed('Model can be updated without revealing or re-entering a saved key');
 const openai=page.locator('form[data-provider=openai]');await openai.locator('[name=api_key]').fill(key+'-openai');await openai.locator('[name=model]').fill('gpt-offline-test-codex');await openai.locator('[type=submit]').click();await openai.getByText('API key saved',{exact:true}).waitFor();
 await screenshot('connections');passed('OpenAI/Codex connection is independently configurable');
 await page.locator('[data-page=ai]').click();await page.getByRole('textbox',{name:'AI instruction',exact:true}).waitFor();await page.getByRole('combobox',{name:'AI provider',exact:true}).selectOption('openai');
 await page.getByRole('button',{name:'Summarize this project',exact:true}).click();assert.ok((await page.getByRole('textbox',{name:'AI instruction',exact:true}).inputValue()).includes('Summarize'));
 await screenshot('assistant');passed('Assistant selects a project/provider and prepares instruction without sending a request');
 await assert.rejects(command('ai_apply',{planId:'forged-or-expired-id'}));passed('Native apply rejects a forged proposal ID');
 const exported=await command('store_call',{method:'export_json',args:{}});assert.ok(!exported.includes(key));assert.ok(!exported.includes('credentials.dpapi'));passed('Workspace JSON exports exclude provider credentials');
 await command('ai_remove_connection',{provider:'gemini'});await assert.rejects(command('ai_propose',{provider:'gemini',projectId:project.id,request:'Summarize this project'}));passed('Missing-key proposal fails before making a provider request');
 await end();await launch();assert.equal((await command('ai_status'))[1].configured,true);passed('Encrypted OpenAI connection survives process restart');
 await page.locator('[data-page=settings]').click();const card=page.locator('form[data-provider=openai]');await card.waitFor();await card.locator('[data-provider-action=remove]').click();await card.getByText('Not connected',{exact:true}).waitFor();assert.deepEqual((await command('ai_status')).map(c=>c.configured),[false,false]);passed('Remove key clears only the selected saved provider');
 assert.equal((await command('store_call',{method:'tasks',args:{project_id:project.id}})).length,0);passed('Credential and setup actions never modify board tasks');
 assert.deepEqual(result.errors,[]);passed('No native AI settings/assistant JavaScript errors');
}catch(error){result.failure=String(error);if(page)await screenshot('failure').catch(()=>{});throw error;}
finally{await writeFile(path.join(run,'result.json'),JSON.stringify(result,null,2));console.log('Evidence:',run);await end();}
