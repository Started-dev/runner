import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createDockerRunner} from './docker.js';
import {auditOptions} from './isolation.js';
import {measurement,dockerTime,startSampler} from './metering.js';
// A fake Docker CLI: a Node script launched by absolute path that records each invocation and emulates a container
// that runs until a kill or forced removal marks it dead (optionally ignoring signals).
const fake=String.raw`const fs=require('fs'),path=require('path'),dir=__dirname;
const argv=process.argv.slice(2);if(argv[0]==='--host')argv.splice(0,2);
const b=JSON.parse(fs.readFileSync(path.join(dir,'behavior.json'),'utf8'));
fs.appendFileSync(path.join(dir,'calls.log'),JSON.stringify(argv)+'\n');
const name=argv.at(-1),mark=s=>path.join(dir,s+'-'+name),exists=s=>fs.existsSync(mark(s));
const dead=()=>exists('dead')?Number(fs.readFileSync(mark('dead'),'utf8')):null;
switch(argv[0]){
 case 'create':process.stdout.write('id\n');break;
 case 'start':{fs.writeFileSync(mark('started'),'1');
  if(b.start==='exit'){process.stdout.write(b.output||'');process.exitCode=b.code??0;break;}
  if(b.start==='flood'){const chunk='x'.repeat(16384);const loop=()=>{if(exists('dead'))process.exit(dead());process.stdout.write(chunk,()=>setImmediate(loop));};loop();break;}
  setInterval(()=>{if(exists('dead'))process.exit(dead());},10);break;}
 case 'kill':{const sig=argv[argv.indexOf('--signal')+1];if(!(b.ignore||[]).includes(sig))fs.writeFileSync(mark('dead'),sig==='SIGTERM'?'143':'137');break;}
 case 'rm':{if(b.rmFails){process.stderr.write('daemon unavailable');process.exitCode=1;break;}if(exists('started')&&!exists('dead'))fs.writeFileSync(mark('dead'),'137');fs.writeFileSync(mark('removed'),'1');break;}
 case 'inspect':{if(exists('removed')){process.stderr.write('No such container');process.exitCode=1;break;}if(b.badInspect){process.stdout.write('not json');break;}
  process.stdout.write(JSON.stringify({Status:'exited',Running:false,ExitCode:dead()??b.code??0,Error:'',OOMKilled:Boolean(b.oom),StartedAt:'2026-12-20T10:00:00.000000001Z',FinishedAt:'2026-12-20T10:00:01.500900000Z'}));break;}
 case 'ps':process.stdout.write((b.ps||[]).map(r=>JSON.stringify(r)).join('\n')+'\n');break;
 default:process.exitCode=2;
}`;
async function fakeDocker(t,behavior){
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'fake-docker-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const binary=path.join(dir,'docker');await fs.writeFile(binary,'#!'+process.execPath+'\n'+fake,{mode:0o755});
 const set=b=>fs.writeFile(path.join(dir,'behavior.json'),JSON.stringify(b));await set(behavior);
 const calls=async()=>(await fs.readFile(path.join(dir,'calls.log'),'utf8').catch(()=>'')).split('\n').filter(Boolean).map(l=>JSON.parse(l));
 return {binary,set,calls,ops:async()=>(await calls()).map(c=>c[0]==='kill'?'kill:'+c[c.indexOf('--signal')+1]:c[0])};
}
const fast={timeoutMs:300,killGraceMs:100};
const runner=(binary,opts={})=>createDockerRunner({docker:{binary},stats:null,...opts});
test('supervised deadline escalates SIGTERM to docker kill, then inspects and removes',async t=>{
 const d=await fakeDocker(t,{start:'hang'});
 const r=await runner(d.binary).runFiles({files:{a:'x'},program:'node',args:[],limits:fast});
 assert.equal(r.timedOut,true);assert.equal(r.code,null);assert.equal(r.signal,'SIGTERM');assert.deepEqual(await d.ops(),['create','start','kill:SIGTERM','inspect','rm']);
 assert.equal(r.usage.timedOut.value,true);assert.equal(r.usage.exitCode.value,143);assert.equal(r.usage.wallMs.source,'docker-state');assert.equal(r.usage.wallMs.value,1501);
 const create=(await d.calls())[0];assert.equal(auditOptions(create.slice(1,create.indexOf('node:22-bookworm-slim'))),true);
 await d.set({start:'hang',ignore:['SIGTERM']});
 const k=await runner(d.binary).runFiles({files:{},program:'node',args:[],limits:fast});assert.equal(k.signal,'SIGKILL');assert.equal(k.usage.exitCode.value,137);
 assert.deepEqual((await d.ops()).slice(5),['create','start','kill:SIGTERM','kill:SIGKILL','inspect','rm']);
});
test('a container that ignores SIGTERM and SIGKILL is force-removed by the escalation',async t=>{
 const d=await fakeDocker(t,{start:'hang',ignore:['SIGTERM','SIGKILL']});
 const r=await runner(d.binary).runFiles({files:{},program:'node',args:[],limits:fast});
 assert.equal(r.timedOut,true);assert.deepEqual(await d.ops(),['create','start','kill:SIGTERM','kill:SIGKILL','rm']);
 assert.equal(r.usage.exitCode.measured,false);assert.equal(r.usage.wallMs.source,'runner-monotonic');assert.equal(r.usage.wallMs.bound,'upper');assert.equal(r.usage.oomKilled.measured,false);
});
test('output byte cap terminates the command',async t=>{
 const d=await fakeDocker(t,{start:'flood'});
 const r=await runner(d.binary).runFiles({files:{},program:'node',args:[],limits:{outputBytes:65536,timeoutMs:20000,killGraceMs:100}});
 assert.equal(r.outputLimited,true);assert.equal(r.timedOut,false);assert.equal(r.code,null);assert.ok(r.usage.outputBytes.value>65536);assert.ok(r.output.length<=24000);
 assert.deepEqual(await d.ops(),['create','start','kill:SIGTERM','inspect','rm']);
});
test('cancellation and errors still remove the container; cleanup failure is reported',async t=>{
 const d=await fakeDocker(t,{start:'hang'});const controller=new AbortController();setTimeout(()=>controller.abort(),150);
 await assert.rejects(runner(d.binary).runFiles({files:{},program:'node',args:[],signal:controller.signal,limits:{timeoutMs:20000,killGraceMs:100}}),/cancelled/);
 assert.deepEqual(await d.ops(),['create','start','kill:SIGTERM','rm']);
 await d.set({start:'exit',badInspect:true});await assert.rejects(runner(d.binary).runFiles({files:{},program:'node',args:[]}),/invalid execution evidence/);assert.deepEqual((await d.ops()).slice(4),['create','start','inspect','rm']);
 await d.set({start:'exit',rmFails:true});await assert.rejects(runner(d.binary).runFiles({files:{},program:'node',args:[]}),/cleanup failed/);
});
test('normal exit reports measured docker evidence, never fabricated CPU or memory',async t=>{
 const d=await fakeDocker(t,{start:'exit',code:3,oom:true,output:'hello'});
 const r=await runner(d.binary).runFiles({files:{},program:'node',args:[],limits:{memoryBytes:64*1048576,cpus:64}});
 assert.equal(r.code,3);assert.equal(r.usage.exitCode.value,3);assert.equal(r.usage.oomKilled.value,true);assert.equal(r.usage.outputBytes.value,5);
 assert.deepEqual(r.usage.cpuMs,{measured:false,value:null,reason:'stats sampling unavailable'});assert.equal(r.usage.peakMemoryBytes.measured,false);
 assert.equal(r.limits.memoryBytes,64*1048576);assert.ok(r.limits.cpus<=os.availableParallelism());assert.equal(r.receipt,undefined);
 assert.deepEqual(await d.ops(),['create','start','inspect','rm']);
 const create=(await d.calls())[0];assert.equal(create[create.indexOf('--memory')+1],'64m');
});
test('stats samples give lower-bound CPU time and peak memory',async t=>{
 const d=await fakeDocker(t,{start:'hang'});let n=0;
 const stats=async()=>{n++;return {cpu_stats:{cpu_usage:{total_usage:n*5e6}},memory_stats:{usage:n*1000,max_usage:n*2000}};};
 const r=await createDockerRunner({docker:{binary:d.binary},stats,sampleMs:50}).runFiles({files:{},program:'node',args:[],limits:fast});
 assert.equal(r.usage.cpuMs.measured,true);assert.equal(r.usage.cpuMs.bound,'lower');assert.ok(r.usage.cpuMs.value>=5);assert.equal(r.usage.cpuMs.samples,n);
 assert.equal(r.usage.peakMemoryBytes.value,n*2000);assert.match(r.usage.peakMemoryBytes.source,/max-usage/);
 const idle=startSampler(async()=>({cpu_stats:{cpu_usage:{total_usage:0}}}),'x',{intervalMs:50,firstMs:1});await new Promise(r=>setTimeout(r,80));assert.equal((await idle.stop()).samples,0);
 assert.equal(dockerTime('0001-01-01T00:00:00Z'),null);assert.equal(dockerTime('2026-12-20T10:00:00.5Z')-dockerTime('2026-12-20T10:00:00Z'),500);
 assert.equal(measurement({}).wallMs.measured,false);
});
test('reaper removes only old, labeled, inactive containers of its own scope',async t=>{
 const now=Date.now(),id=c=>'started-'+c.repeat(8)+'-'+c.repeat(4)+'-'+c.repeat(4)+'-'+c.repeat(4)+'-'+c.repeat(12);
 const row=(name,scope,created)=>({ID:'x',Names:name,Labels:'dev.started.runner=preview,dev.started.runner.scope='+scope+',dev.started.runner.created='+created});
 const d=await fakeDocker(t,{ps:[row(id('a'),'default',now-7200000),row(id('b'),'default',now-1000),row(id('c'),'other',now-7200000),row('unrelated','default',0),{Names:id('d'),Labels:'dev.started.runner.scope=default'}]});
 const r=await runner(d.binary).reap();
 assert.deepEqual(r,{removed:[id('a')],failed:[],kept:4});
 const calls=await d.calls();assert.deepEqual(calls[0],['ps','--all','--no-trunc','--filter','label=dev.started.runner.scope=default','--format','{{json .}}']);assert.deepEqual(calls[1],['rm','--force','--volumes',id('a')]);
 assert.deepEqual((await runner(d.binary).reap({olderThanMs:500})).removed,[id('a'),id('b')]);
 assert.throws(()=>createDockerRunner({docker:{binary:'relative/docker'}}),/absolute/);assert.throws(()=>createDockerRunner({orphanAgeMs:5}),/supervision/);
});
