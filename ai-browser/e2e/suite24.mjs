// Shared memory MCP, optional external memory, and context-aware UI links.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { launch, listen, run, sleep, startFixtures, startModel } from './harness.mjs';

const waitFor=async fn=>{
  const end=Date.now()+25000;
  while(Date.now()<end){const result=await fn();if(result)return result;await sleep(75)}
  throw new Error('Memory integration condition timed out');
};
const reserve=async()=>{const server=await listen((_q,r)=>r.end());await new Promise(resolve=>server.server.close(resolve));return server.port};
const descriptor=app=>JSON.parse(fs.readFileSync(path.join(app.data,'memory','shennong-service.json'),'utf8'));
const stopped=pid=>{assert(Number.isSafeInteger(pid)&&pid>0);try{process.kill(pid,0);return false}catch(error){if(error.code==='ESRCH')return true;throw error}};
const closeWindow=async app=>{
  await app.invoke('shell_window',{operation:'close'}).catch(()=>{});
  await waitFor(()=>app.child.exitCode!==null||app.child.signalCode!==null);
};
const memoryCall=async(service,name,args)=>{
  const headers={'Content-Type':'application/json',Accept:'application/json, text/event-stream',Authorization:`Bearer ${service.token}`};
  const request=body=>fetch(service.url+'/memmcp',{method:'POST',headers,body:JSON.stringify(body)});
  const initialized=await request({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'owner-lifetime',version:'1'}}});
  assert.equal(initialized.status,200);
  await initialized.json();
  headers['Mcp-Session-Id']=initialized.headers.get('Mcp-Session-Id');
  assert.equal((await request({jsonrpc:'2.0',method:'notifications/initialized'})).status,202);
  const reply=await (await request({jsonrpc:'2.0',id:2,method:'tools/call',params:{name,arguments:args}})).json();
  assert(reply.result&&!reply.result.isError,JSON.stringify(reply));
  return reply.result.structuredContent.result;
};
const model=await startModel(()=>'Chat works without memory.');
const fixture=await startFixtures();
let app,other,settings;
let replacement;
let failed;
try{
  app=await launch({modelPort:model.port,debugPort:await reserve(),captureOutput:true});
  failed=await run([
    ['managed memory opens its authenticated Shennong UI in a new tab',async()=>{
      await app.invoke('shell_settings',{operation:'open',section:'mcp'});
      settings=await app.pageWith(/pages\/settings\.html/);
      await waitFor(async()=> (await app.invoke('shell_agent',{operation:'state_get'})).memory?.status==='connected');
      const state=await app.invoke('shell_agent',{operation:'state_get'});
      assert.equal(state.memory.managed,true);
      assert.equal(path.resolve(state.memory.directory).toLowerCase(),path.resolve(app.data,'memory').toLowerCase());
      assert.equal(await settings.getByLabel(/Local memory directory/).inputValue(),state.memory.directory);
      await settings.getByRole('button',{name:'Open River memory'}).click();
      const portal=await waitFor(()=>app.ctx.pages().find(page=>page.url().startsWith(new URL(state.memory.url).origin+'/ui/')));
      await portal.locator('#search-form').waitFor({timeout:10000}).catch(async error=>{
        throw new Error(`${error.message}; portal body: ${(await portal.locator('body').textContent()).slice(0,400)}`);
      });
      assert.equal((await portal.locator('#mode option').allTextContents()).length,3);
    }],
    ['independent River instances configured with the same directory share the service',async()=>{
      const descriptor=JSON.parse(fs.readFileSync(path.join(app.data,'memory','shennong-service.json'),'utf8'));
      other=await launch({modelPort:model.port,debugPort:await reserve()});
      await other.invoke('shell_agent',{operation:'config_set',memory_directory:path.join(app.data,'memory')});
      await waitFor(async()=> (await other.invoke('shell_agent',{operation:'state_get'})).memory?.status==='connected');
      const first=await app.invoke('shell_agent',{operation:'state_get'});
      const second=await other.invoke('shell_agent',{operation:'state_get'});
      assert.equal(second.memory.url,first.memory.url);
      assert.equal(JSON.parse(fs.readFileSync(path.join(app.data,'memory','shennong-service.json'),'utf8')).pid,descriptor.pid);
      await other.close();other=null;
      const response=await fetch(descriptor.url+'/v1/health/ready',{headers:{Authorization:`Bearer ${descriptor.token}`}});
      assert.equal(response.status,200,'closing another River must not stop shared memory');
    }],
    ['external memory displays the server-reported directory read-only',async()=>{
      await app.invoke('shell_settings',{operation:'open',section:'mcp'});
      const descriptor=JSON.parse(fs.readFileSync(path.join(app.data,'memory','shennong-service.json'),'utf8'));
      await settings.getByLabel('Connect to an existing memory MCP server').check();
      await settings.getByLabel('Memory MCP URL').fill(descriptor.url+'/memmcp');
      await settings.getByLabel('Bearer token (optional)').fill(descriptor.token);
      await settings.getByRole('button',{name:'Save',exact:true}).click();
      const memory=await waitFor(async()=>{
        const {memory}=await app.invoke('shell_agent',{operation:'state_get'});
        return memory?.managed===false&&memory.status==='connected'&&memory.directory&&memory;
      });
      const directory=settings.getByLabel('Server memory directory');
      await waitFor(async()=>await directory.inputValue()===memory.directory);
      assert.equal(await directory.evaluate(input=>input.readOnly),true);
    }],
    ['Open River memory from a settings cell opens another cell without replacing settings',async()=>{
      const grid=await app.invoke('shell_canvas',{operation:'open',cols:2,rows:1,urls:['native://settings']});
      await waitFor(()=>app.ctx.pages().filter(page=>/pages\/settings\.html/.test(page.url())).length>=2);
      const cellSettings=app.ctx.pages().filter(page=>/pages\/settings\.html/.test(page.url())).at(-1);
      await cellSettings.getByRole('button',{name:'Open River memory'}).click();
      const state=await waitFor(async()=>{
        const state=await app.invoke('shell_canvas',{operation:'state_get',canvas_id:grid.canvas_id});
        return state.cells.some(cell=>cell.url?.includes('/ui/'))&&state;
      });
      assert(state.cells.some(cell=>cell.url==='native://settings'));
      assert(state.cells.some(cell=>cell.url?.includes('/ui/')));
      const portal=app.ctx.pages().filter(page=>page.url().includes('/ui/')).at(-1);
      await portal.locator('#search-form').waitFor();
    }],
    ['an unavailable configured memory MCP reports its error without breaking an agent answer',async()=>{
      await app.invoke('shell_agent',{operation:'config_set',memory_mcp:{id:'river-memory',name:'River memory',url:`http://127.0.0.1:${await reserve()}/memmcp`,enabled:true}});
      await waitFor(async()=> (await app.invoke('shell_agent',{operation:'state_get'})).memory?.status==='error');
      const memory=(await app.invoke('shell_agent',{operation:'state_get'})).memory;
      assert(memory.error);
      assert.equal(memory.managed,false);
      await app.invoke('shell_tab',{operation:'open',url:`http://127.0.0.1:${fixture.port}`});
      await app.invoke('shell_ui',{operation:'shortcut',name:'ask_ai'});
      const side=await app.pageWith(/sidebar\.html/);
      await side.waitForFunction(()=>!!window.__agentUi);
      await side.evaluate(()=>window.__agentUi.send('Reply without memory'));
      await waitFor(async()=>{
        const session=await app.invoke('shell_ai',{operation:'session_get'});
        const turn=session.turns.at(-1);
        if(turn?.status==='error')throw new Error(turn.error);
        return turn?.text==='Chat works without memory.'&&turn?.status==='done';
      });
    }],
    ['closing the owner stops Shennong and a remaining River starts a replacement without losing memory',async()=>{
      const ownerService=descriptor(app);
      await memoryCall(ownerService,'memory_put',{key:'owner-lifetime',value:{text:'durable across owners'}});
      other=await launch({modelPort:model.port,debugPort:await reserve()});
      await other.invoke('shell_agent',{operation:'config_set',memory_directory:path.join(app.data,'memory')});
      await waitFor(async()=>{
        const {memory}=await other.invoke('shell_agent',{operation:'state_get'});
        return memory?.status==='connected'&&memory.url===ownerService.url+'/memmcp';
      });
      await closeWindow(app);
      await waitFor(()=>stopped(ownerService.pid));
      await other.invoke('shell_agent_mcp',{operation:'retry',id:'river-memory'});
      await waitFor(async()=>{
        const {memory}=await other.invoke('shell_agent',{operation:'state_get'});
        replacement=descriptor(app);
        return memory?.status==='connected'&&replacement.pid!==ownerService.pid&&memory.url===replacement.url+'/memmcp';
      });
      assert.equal((await memoryCall(replacement,'memory_get',{key:'owner-lifetime'})).value.text,'durable across owners');
    }],
    ['the replacement exits with its new owning River',async()=>{
      assert(replacement);
      await closeWindow(other);
      await waitFor(()=>stopped(replacement.pid));
    }],
    ['an abruptly terminated River also leaves no owned Shennong behind',async()=>{
      const crashed=await launch({withProvider:false,debugPort:await reserve()});
      try{
        await waitFor(async()=> (await crashed.invoke('shell_agent',{operation:'state_get'})).memory?.status==='connected');
        const service=descriptor(crashed);
        crashed.child.kill();
        await waitFor(()=>crashed.child.exitCode!==null||crashed.child.signalCode!==null);
        await waitFor(()=>stopped(service.pid));
      }finally{await crashed.close()}
    }],
  ]);
}finally{
  if(other)await other.close();
  if(app)await app.close();
  model.close();fixture.close();
}
process.exitCode=failed?1:0;
