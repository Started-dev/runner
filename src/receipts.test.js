import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {randomBytes} from 'node:crypto';
import {canonicalJson,createReceiptSigner,verifyUsageReceipt,decodeReceiptKey,loadReceiptKey,receiptKeyId} from './receipts.js';
import {createDockerRunner} from './docker.js';
import {createRunnerServer,runnerFromEnv} from './server.js';
const vector=JSON.parse(await fs.readFile(new URL('../test/fixtures/receipt-v1.json',import.meta.url),'utf8'));
const ok=(output='')=>({code:0,signal:null,output,timedOut:false,aborted:false});
const fixedNow=Date.parse(vector.receipt.payload.issuedAt);
test('canonical JSON is key-order independent and rejects ambiguous values',()=>{
 assert.equal(canonicalJson({b:1,a:[true,null,'é',{d:0.5,c:-0}]}),'{"a":[true,null,"é",{"c":0,"d":0.5}],"b":1}');
 assert.equal(canonicalJson({x:{b:2,a:1}}),canonicalJson({x:{a:1,b:2}}));
 for(const bad of [{a:undefined},{a:NaN},{a:Infinity},{a:()=>1},{a:new Date(0)},{a:1n},new Map()])assert.throws(()=>canonicalJson(bad));
 let deep={};for(let i=0;i<20;i++)deep={d:deep};assert.throws(()=>canonicalJson(deep),/deep/);assert.throws(()=>canonicalJson({s:'x'.repeat(40000)}),/too large/);
});
test('fixed v1 test vector verifies; any tamper, wrong key or binding mismatch is rejected',()=>{
 const key=Buffer.from(vector.keyHex,'hex'),receipt=vector.receipt;
 assert.equal(receipt.keyId,receiptKeyId(key));
 const p=verifyUsageReceipt(receipt,{key,now:fixedNow,expect:{subject:'cloud/22222222-2222-4222-8222-222222222222/1',commandIndex:0}});assert.equal(p.usage.cpuMs.value,800);
 // Reordered keys canonicalize identically.
 const reordered=JSON.parse(JSON.stringify(receipt,Object.keys(receipt).reverse()));assert.ok(verifyUsageReceipt({...reordered,payload:Object.fromEntries(Object.entries(receipt.payload).reverse())},{key,now:fixedNow}));
 const tamper=fn=>{const r=structuredClone(receipt);fn(r);return r;};
 for(const r of [tamper(r=>{r.payload.usage.cpuMs.value=1;}),tamper(r=>{r.payload.limits.memoryBytes*=2;}),tamper(r=>{r.payload.nonce='f'.repeat(32);}),tamper(r=>{r.payload.binding.commandIndex=1;}),tamper(r=>{r.payload.extra=true;}),tamper(r=>{r.mac=(r.mac.startsWith('A')?'B':'A')+r.mac.slice(1);}),tamper(r=>{r.mac=r.mac.slice(0,-1)+String.fromCharCode(r.mac.charCodeAt(42)+1);}) /* includes non-canonical padding bits */])
  assert.throws(()=>verifyUsageReceipt(r,{key,now:fixedNow}),/signature mismatch/);
 assert.throws(()=>verifyUsageReceipt(tamper(r=>{r.keyId='other';}),{key,now:fixedNow}),/Unknown receipt key/);
 assert.throws(()=>verifyUsageReceipt(receipt,{key:randomBytes(32),now:fixedNow}),/Unknown receipt key/);
 assert.throws(()=>verifyUsageReceipt(receipt,{keys:{[receipt.keyId]:randomBytes(32)},now:fixedNow}),/signature mismatch/);
 assert.throws(()=>verifyUsageReceipt(tamper(r=>{r.alg='none';}),{key}),/Malformed/);assert.throws(()=>verifyUsageReceipt(tamper(r=>{r.extra=1;}),{key}),/Malformed/);
 assert.throws(()=>verifyUsageReceipt(receipt,{key,now:fixedNow,expect:{subject:'cloud/x/2'}}),/binding mismatch: subject/);
 assert.throws(()=>verifyUsageReceipt(receipt,{key,now:fixedNow+3600000,maxAgeMs:60000}),/freshness/);assert.throws(()=>verifyUsageReceipt(receipt,{key,now:fixedNow-3600000}),/freshness/);
});
test('signer embeds nonce and time, never exposes the key; key files must be private',async t=>{
 const key=randomBytes(32),s=createReceiptSigner({key,keyId:'k1'}),a=s.sign({x:1}),b=s.sign({x:1});
 assert.notEqual(a.payload.nonce,b.payload.nonce);assert.equal(verifyUsageReceipt(a,{keys:{k1:key}}).x,1);assert.equal(JSON.stringify(s),'{"keyId":"k1","alg":"HMAC-SHA256"}');
 assert.throws(()=>createReceiptSigner({key:randomBytes(16)}),/32 bytes/);assert.throws(()=>decodeReceiptKey('short'),/32 bytes/);
 assert.deepEqual(decodeReceiptKey(key.toString('hex')),key);assert.deepEqual(decodeReceiptKey(key.toString('base64url')+'\n'),key);
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'receipt-key-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));const file=path.join(dir,'key');
 await fs.writeFile(file,key.toString('hex'),{mode:0o644});await fs.chmod(file,0o644);await assert.rejects(loadReceiptKey(file),/private/);
 await fs.chmod(file,0o600);assert.deepEqual(await loadReceiptKey(file),key);await assert.rejects(loadReceiptKey('relative'),/absolute/);
 const link=path.join(dir,'link');await fs.symlink(file,link);await assert.rejects(loadReceiptKey(link));
 const fromEnv=await runnerFromEnv({RUNNER_RECEIPT_KEY_FILE:file,RUNNER_RECEIPT_KEY_ID:'env-key'});assert.equal(fromEnv.receiptKeyId,'env-key');assert.equal(fromEnv.capabilities.receipts,true);
 await assert.rejects(runnerFromEnv({RUNNER_RECEIPT_KEY_FILE:file,RUNNER_RECEIPT_KEY:key.toString('hex')}),/not both/);
});
test('runner signs a receipt binding session, command index, limits and measurements',async()=>{
 const key=randomBytes(32);
 const runner=createDockerRunner({receipts:{key},invoke:async args=>args[0]==='inspect'?ok(JSON.stringify({Status:'exited',Running:false,ExitCode:0,Error:'',OOMKilled:false,StartedAt:'2026-12-20T10:00:00Z',FinishedAt:'2026-12-20T10:00:02Z'})):ok()});
 const r=await runner.runFiles({files:{},program:'node',args:['-v'],limits:{memoryBytes:128*1048576},receipt:{session:'s-1',subject:'job/1',commandIndex:4}});
 const p=verifyUsageReceipt(r.receipt,{key,expect:{session:'s-1',subject:'job/1',commandIndex:4}});
 assert.equal(p.limits.memoryBytes,128*1048576);assert.equal(p.usage.wallMs.value,2000);assert.equal(p.usage.exitCode.value,0);assert.equal(p.command.exitCode,0);assert.equal(p.binding.sequence,1);assert.equal(p.runner.version,'0.5.0');
 assert.deepEqual(p.usage,r.usage);assert.equal(p.usage.outputBytes.measured,false);
 const second=await runner.runFiles({files:{},program:'node',args:[]});const q=verifyUsageReceipt(second.receipt,{key});assert.equal(q.binding.sequence,2);assert.equal(q.binding.commandIndex,1);assert.equal(q.binding.subject,null);
 await assert.rejects(runner.runFiles({files:{},program:'node',args:[],receipt:{subject:'bad subject'}}),/receipt binding/);
 await assert.rejects(runner.runFiles({files:{},program:'node',args:[],limits:{gpus:1}}),/Unknown resource limit/);
});
test('HTTP API exposes limits, validates requested limits, and serves the signed receipt',async t=>{
 const secret='test-secret-abcdefghijklmnopqrstuvwxyz',key=randomBytes(32);
 const runner=createDockerRunner({receipts:{key},resources:{maximums:{memoryBytes:256*1048576}},invoke:async args=>args[0]==='inspect'?ok(JSON.stringify({Status:'exited',Running:false,ExitCode:0,Error:''})):ok()});
 const s=createRunnerServer({secret,runner});await new Promise(r=>s.listen(0,'127.0.0.1',r));t.after(()=>s.close());
 const url='http://127.0.0.1:'+s.address().port,auth={authorization:'Bearer '+secret,'content-type':'application/json'};
 assert.equal((await fetch(url+'/v1/limits')).status,401);
 const limits=await (await fetch(url+'/v1/limits',{headers:auth})).json();assert.equal(limits.maximums.memoryBytes,256*1048576);assert.equal(limits.defaults.memoryBytes,256*1048576);
 const fp=await (await fetch(url+'/fingerprint',{headers:auth})).json();assert.deepEqual(fp.receipts,{alg:'HMAC-SHA256',keyId:runner.receiptKeyId});assert.equal(fp.limits,true);assert.equal(fp.version,'0.5.0');
 const body={kit:{tools:{deny:['wallet.sign']}},command:{program:'node',args:['-v']},confirm:true,files:{}};
 const post=b=>fetch(url+'/v1/sessions',{method:'POST',headers:auth,body:JSON.stringify(b)});
 for(const bad of [{limits:{memoryBytes:'big'}},{limits:[]},{limits:{nope:1}},{receipt:{subject:'a b'}},{receipt:{subject:'x',session:'forged'}}])assert.equal((await post({...body,...bad})).status,400,JSON.stringify(bad));
 const created=await (await post({...body,limits:{memoryBytes:1073741824,pids:32},receipt:{subject:'cloud/job/1'}})).json();assert.deepEqual(created.clampedLimits,['memoryBytes']);assert.equal(created.limits.pids,32);
 await new Promise(r=>setTimeout(r,50));
 const view=await (await fetch(url+'/v1/sessions/'+created.id,{headers:auth})).json();assert.equal(view.status,'ok');assert.equal(view.result.limits.memoryBytes,256*1048576);
 const receipt=await (await fetch(url+'/v1/sessions/'+created.id+'/receipt',{headers:auth})).json();
 const p=verifyUsageReceipt(receipt,{key,expect:{session:created.id,subject:'cloud/job/1',commandIndex:0}});assert.equal(p.limits.pids,32);assert.deepEqual(p.clampedLimits,['memoryBytes']);
 assert.equal((await fetch(url+'/v1/sessions/00000000-0000-0000-0000-000000000000/receipt',{headers:auth})).status,404);
});
