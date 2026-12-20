import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomBytes,randomUUID} from 'node:crypto';
import {createDockerRunner,verifyUsageReceipt} from '../src/index.js';
// Real Docker: enforced profile from inside the container, OOM evidence, deadline escalation, output cap, measurement, receipts, reaper.
const docker=(...args)=>execFileSync('docker',args,{encoding:'utf8'}).trim();
const labeled=scope=>docker('ps','--all','--filter','label=dev.started.runner.scope='+scope,'--format','{{.Names}}');
test('real Docker: enforced isolation profile is visible from inside the container',{timeout:120000},async()=>{
 const runner=createDockerRunner({scope:'itest-profile'});
 const code=`const fs=require('node:fs'),cp=require('node:child_process'),assert=require('node:assert/strict');
 const status=fs.readFileSync('/proc/self/status','utf8'),limits=fs.readFileSync('/proc/self/limits','utf8');
 assert.equal(process.getuid(),65532);assert.match(status,/CapEff:\\s+0+\\n/);assert.match(status,/CapBnd:\\s+0+\\n/);assert.match(status,/NoNewPrivs:\\s+1/);
 assert.match(limits,/Max open files\\s+256\\s+256/);assert.match(limits,/Max processes\\s+200\\s+200/);
 assert.throws(()=>fs.writeFileSync('/etc/x','no'));assert.throws(()=>fs.writeFileSync('/snapshot/x','no'));
 fs.writeFileSync('/tmp/run.sh','#!/bin/sh\\necho ran\\n',{mode:0o755});assert.throws(()=>cp.execFileSync('/tmp/run.sh'),/EACCES/);
 const mem=['/sys/fs/cgroup/memory.max','/sys/fs/cgroup/memory/memory.limit_in_bytes'].find(f=>fs.existsSync(f));assert.equal(Number(fs.readFileSync(mem,'utf8')),96*1048576);
 const pids=['/sys/fs/cgroup/pids.max','/sys/fs/cgroup/pids/pids.max'].find(f=>fs.existsSync(f));assert.equal(fs.readFileSync(pids,'utf8').trim(),'48');
 assert.equal(fs.existsSync('/var/run/docker.sock'),false);console.log('profile checks passed');`;
 const r=await runner.runFiles({files:{},program:'node',args:['-e',code],limits:{memoryBytes:96*1048576,pids:48,nofile:256,nproc:200,timeoutMs:20000}});
 assert.equal(r.code,0,r.output);assert.match(r.output,/profile checks passed/);assert.equal(r.usage.exitCode.value,0);assert.equal(r.usage.wallMs.source,'docker-state');assert.equal(labeled('itest-profile'),'');
});
test('real Docker: OOM kill, measured CPU and memory, and a verifiable receipt',{timeout:120000},async()=>{
 const key=randomBytes(32),runner=createDockerRunner({scope:'itest-meter',receipts:{key},sampleMs:100});
 const oom=await runner.runFiles({files:{},program:'node',args:['-e','const a=[];for(;;)a.push(Buffer.alloc(8*1048576,1));'],limits:{memoryBytes:64*1048576,timeoutMs:30000}});
 assert.equal(oom.usage.oomKilled.value,true,oom.output);assert.equal(oom.code,137);
 const busy=await runner.runFiles({files:{},program:'node',args:['-e','const b=Buffer.alloc(40*1048576,1);const end=Date.now()+1500;while(Date.now()<end);console.log(b.length)'],limits:{timeoutMs:20000},receipt:{subject:'itest/1'}});
 assert.equal(busy.code,0,busy.output);assert.equal(busy.usage.cpuMs.measured,true);assert.ok(busy.usage.cpuMs.value>=500,JSON.stringify(busy.usage.cpuMs));
 assert.equal(busy.usage.peakMemoryBytes.measured,true);assert.ok(busy.usage.peakMemoryBytes.value>=40*1048576,JSON.stringify(busy.usage.peakMemoryBytes));
 assert.ok(busy.usage.wallMs.value>=1400&&busy.usage.wallMs.value<10000);
 const p=verifyUsageReceipt(busy.receipt,{key,expect:{subject:'itest/1'}});assert.deepEqual(p.usage,busy.usage);assert.equal(p.command.exitCode,0);
});
test('real Docker: a process ignoring SIGTERM is killed at the deadline, output cap terminates, nothing is left running',{timeout:120000},async()=>{
 const runner=createDockerRunner({scope:'itest-kill'});
 const t0=Date.now(),r=await runner.runFiles({files:{},program:'node',args:['-e',"process.on('SIGTERM',()=>console.log('ignored TERM'));setInterval(()=>{},1000)"],limits:{timeoutMs:1500,killGraceMs:1000}});
 assert.equal(r.timedOut,true);assert.equal(r.signal,'SIGKILL');assert.match(r.output,/ignored TERM/);assert.equal(r.usage.exitCode.value,137);assert.ok(Date.now()-t0<15000);
 const flood=await runner.runFiles({files:{},program:'node',args:['-e',"const fs=require('node:fs'),s='x'.repeat(65536);for(;;)fs.writeSync(1,s)"],limits:{outputBytes:262144,timeoutMs:20000,killGraceMs:500}});
 assert.equal(flood.outputLimited,true,JSON.stringify({...flood,output:flood.output.slice(-200)}));assert.equal(flood.code,null);assert.ok(flood.usage.outputBytes.value>262144);
 assert.equal(labeled('itest-kill'),'');
});
test('real Docker: startup reaper removes an orphaned labeled container of its scope',{timeout:60000},async()=>{
 const name='started-'+randomUUID();
 docker('create','--name',name,'--label','dev.started.runner.scope=itest-reap','--label','dev.started.runner.created='+(Date.now()-7200000),'--network','none','node:22-bookworm-slim','true');
 try{const r=await createDockerRunner({scope:'itest-reap'}).reap();assert.deepEqual(r.removed,[name]);assert.equal(labeled('itest-reap'),'');}
 finally{try{docker('rm','--force',name);}catch{}}
});
