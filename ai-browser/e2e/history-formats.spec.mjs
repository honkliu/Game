import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { launch, listen, run, sleep } from './harness.mjs';

const waitFor=async fn=>{
  const end=Date.now()+25000;
  while(Date.now()<end){const result=await fn();if(result)return result;await sleep(75)}
  throw new Error('History format condition timed out');
};
const port=await listen((_request,response)=>response.end());
await new Promise(resolve=>port.server.close(resolve));
const app=await launch({withProvider:false,debugPort:port.port});
let failed;
try{
  const memory=await waitFor(async()=>{
    const {memory}=await app.invoke('shell_agent',{operation:'state_get'});
    return memory?.status==='connected'&&memory;
  });
  const descriptor=JSON.parse(fs.readFileSync(path.join(app.data,'memory','shennong-service.json'),'utf8'));
  const headers={'Content-Type':'application/json',Accept:'application/json, text/event-stream',Authorization:`Bearer ${descriptor.token}`};
  const rpc=async(method,params)=>fetch(descriptor.url+'/memmcp',{
    method:'POST',headers,body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}),
  });
  const initialized=await rpc('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'history-formats',version:'1'}});
  assert.equal(initialized.status,200);
  await initialized.json();
  headers['Mcp-Session-Id']=initialized.headers.get('Mcp-Session-Id');
  const notified=await fetch(descriptor.url+'/memmcp',{
    method:'POST',headers,body:JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'}),
  });
  assert.equal(notified.status,202);
  const answer='## Findings\n\nA **Markdown** answer.\n\n| Format | Purpose |\n|---|---|\n| JSON | Original |\n| MD | Sharing |';
  const put=await (await rpc('tools/call',{name:'memory_put',arguments:{key:'formatsharefixture',value:{
    kind:'conversation_turn',question:'formatsharefixture',answer,mode:'agent',status:'answered',created_at:Date.now(),
    tools:[{name:'read_file',ok:true,arguments:{path:'README.md'},result:{text:'# Full file\n\n'+'Original evidence. '.repeat(200)}}],
  }}})).json();
  assert(put.result&&!put.result.isError,JSON.stringify(put));
  const search=await (await fetch(descriptor.url+'/v1/search',{
    method:'POST',headers,body:JSON.stringify({mode:'text',query:'formatsharefixture',limit:1}),
  })).json();
  const hit=search.results[0];
  assert(hit,'indexed history is searchable');
  const original=await (await fetch(`${descriptor.url}/v1/documents/${hit.document_id}?source=${encodeURIComponent(hit.source)}`,{headers})).json();
  const params=new URLSearchParams({document:hit.document_id,source:hit.source,format:'md'});
  await app.invoke('shell_tab',{operation:'open',url:memory.ui_url});
  const portal=await waitFor(()=>app.ctx.pages().find(page=>page.url().startsWith(descriptor.url+'/ui/')));
  await portal.goto(descriptor.url+'/ui/?'+params);
  await portal.locator('#record-md[aria-current="true"]').waitFor();
  const noteText='# Saved article\n\n**Page content**\n\n| Part | Status |\n|---|---|\n| Article | Saved |';
  failed=await run([
    ['history has only JSON and MD links, with no raw JSON inside Markdown',async()=>{
      assert.deepEqual(await portal.locator('.preview-bar a:visible').allTextContents(),['JSON','MD']);
      assert.equal(await portal.locator('.preview-bar select').count(),0);
      assert.equal(await portal.locator('#download-record').count(),0);
      assert.equal(await portal.locator('[data-field="answer"] strong').textContent(),'Markdown');
      assert.equal(await portal.locator('[data-field="answer"] table tbody tr').count(),2);
      assert.equal(await portal.locator('.history-raw').count(),0);
      assert(!(await portal.locator('#document-content').textContent()).includes('Result JSON'));
      const shared=new URL(await portal.locator('#record-md').getAttribute('href'),descriptor.url);
      assert.equal(shared.searchParams.get('source'),hit.source);
      assert.equal(shared.searchParams.get('format'),'md');
    }],
    ['every tree branch starts expanded and can be manually folded without truncating Markdown',async()=>{
      const branches=portal.locator('details.structured-branch');
      assert(await branches.count()>5);
      assert.equal(await branches.evaluateAll(nodes=>nodes.every(node=>node.open)),true);
      assert.equal(await portal.locator('[data-field="text"] p').textContent(),'Original evidence. '.repeat(200));
      const value=portal.locator('details.structured-branch:has(> .structured-children[data-field="value"])');
      await value.locator(':scope > summary').click();
      assert.equal(await portal.locator('[data-field="answer"] strong').isVisible(),false);
      await value.locator(':scope > summary').click();
      assert.equal(await portal.locator('[data-field="answer"] strong').isVisible(),true);
    }],
    ['JSON and MD links switch formats and reopen the same original record',async()=>{
      await portal.locator('#record-json').click();
      assert.equal(new URL(portal.url()).searchParams.get('format'),'json');
      assert.equal(await portal.locator('#document-content').textContent(),original.content);
      const shared=new URL(await portal.locator('#record-json').getAttribute('href'),descriptor.url);
      assert.equal(shared.searchParams.get('source'),hit.source);
      assert.equal(shared.searchParams.get('format'),'json');
      await portal.goto(shared.href);
      await portal.locator('#record-json[aria-current="true"]').waitFor();
      assert.equal(await portal.locator('#document-content').textContent(),original.content);
      await portal.locator('#record-md').click();
      assert.equal(new URL(portal.url()).searchParams.get('format'),'md');
      assert.equal(await portal.locator('[data-field="answer"] strong').textContent(),'Markdown');
    }],
    ...[
      {key:'notemarkdownfixture',value:{kind:'note',site:'example.test',text:noteText}},
      {key:'othermarkdownfixture',value:{category:'custom',segments:[{arbitrary_body:noteText}]}},
    ].map(fixture=>[`${fixture.key} renders Markdown content independently of its schema`,async()=>{
      const saved=await (await rpc('tools/call',{name:'memory_put',arguments:fixture})).json();
      assert(saved.result&&!saved.result.isError,JSON.stringify(saved));
      const results=await (await fetch(descriptor.url+'/v1/search',{
        method:'POST',headers,body:JSON.stringify({mode:'text',query:fixture.key,limit:1}),
      })).json();
      const note=results.results[0];
      assert(note);
      const noteParams=new URLSearchParams({document:note.document_id,source:note.source,format:'md'});
      await portal.goto(descriptor.url+'/ui/?'+noteParams);
      await portal.locator('#record-md[aria-current="true"]').waitFor();
      assert.deepEqual(await portal.locator('.preview-bar a:visible').allTextContents(),['JSON','MD']);
      assert.equal(await portal.locator('#document-content h1').textContent(),'Saved article');
      assert.equal(await portal.locator('#document-content strong').textContent(),'Page content');
      assert.equal(await portal.locator('#document-content table tbody tr').count(),1);
      await portal.locator('#record-json').click();
      const originalNote=await (await fetch(`${descriptor.url}/v1/documents/${note.document_id}?source=${encodeURIComponent(note.source)}`,{headers})).json();
      assert.equal(await portal.locator('#document-content').textContent(),originalNote.content);
      await portal.reload();
      await portal.locator('#record-json[aria-current="true"]').waitFor();
      assert.deepEqual(JSON.parse(await portal.locator('#document-content').textContent()).value,fixture.value);
    }]),
  ]);
}finally{
  await app.close();
}
process.exitCode=failed?1:0;
