import {test} from 'node:test';
import assert from 'node:assert/strict';
import {isolationArgs,auditOptions,resourceConfig,resolveLimits,defaultLimits,hardMaximums,limitKeys,dockerBytes,ISOLATION_PROFILE} from './isolation.js';
import {containerArgs,installArgs} from './docker.js';
const value=(flags,f)=>flags[flags.indexOf(f)+1];
const all=(flags,f)=>flags.flatMap((x,i)=>x===f?[flags[i+1]]:[]);
test('isolation builder emits every enforced flag with policy values',()=>{
 const limits={...defaultLimits,cpus:1.5,memoryBytes:256*1048576,pids:32,nofile:512,nproc:300,tmpBytes:8*1048576};
 const f=isolationArgs({name:'started-x',limits,scope:'ci',instance:'abc',createdAt:42,work:{path:'/work',bytes:2*1048576}});
 for(const flag of ['--read-only','--init','--no-healthcheck'])assert.ok(f.includes(flag),flag);
 assert.equal(value(f,'--network'),'none');assert.equal(value(f,'--cap-drop'),'ALL');assert.equal(value(f,'--security-opt'),'no-new-privileges:true');assert.equal(value(f,'--user'),'65532:65532');
 assert.equal(value(f,'--pids-limit'),'32');assert.equal(value(f,'--memory'),'256m');assert.equal(value(f,'--memory-swap'),'256m');assert.equal(value(f,'--cpus'),'1.5');assert.equal(value(f,'--pull'),'never');assert.equal(value(f,'--log-driver'),'none');assert.equal(value(f,'--ipc'),'private');assert.equal(value(f,'--name'),'started-x');
 assert.deepEqual(all(f,'--ulimit'),['nofile=512:512','nproc=300:300']);
 assert.deepEqual(all(f,'--tmpfs'),['/work:rw,nosuid,nodev,size=2m,mode=1777','/tmp:rw,nosuid,nodev,noexec,size=8m,mode=1777']);
 assert.deepEqual(all(f,'--label'),['dev.started.runner=preview','dev.started.runner.scope=ci','dev.started.runner.phase=command','dev.started.runner.instance=abc','dev.started.runner.created=42','dev.started.runner.profile='+ISOLATION_PROFILE]);
 assert.ok(!f.some(x=>/privileged|cap-add|docker\.sock|--volume|^-v$/.test(x)));
 // nproc is per-uid host-wide, so it is only applied to the dedicated sandbox uid.
 assert.deepEqual(all(isolationArgs({name:'i',limits,network:'bridge',phase:'install',user:'1000:1000'}),'--ulimit'),['nofile=512:512']);
 assert.equal(dockerBytes(1048577),'1048577');
});
test('isolation builder rejects root, network escapes and malformed labels',()=>{
 const base={name:'n',limits:defaultLimits};
 for(const bad of [{user:'0:0'},{user:'1000:0'},{user:'root'},{network:'host'},{network:'bridge'},{network:'bridge',phase:'command'},{name:'-x'},{name:'a b'},{scope:'UPPER'},{instance:'a,b'},{limits:{...defaultLimits,memoryBytes:-1}},{limits:{...defaultLimits,cpus:Infinity}}])assert.throws(()=>isolationArgs({...base,...bad}),undefined,JSON.stringify(bad));
});
test('resource policy: defaults, clamping to operator maximums, rejection of invalid input',()=>{
 const config=resourceConfig({maximums:{memoryBytes:1073741824,cpus:2,timeoutMs:20000},hostCpus:8});
 assert.equal(config.defaults.timeoutMs,20000);assert.equal(config.defaults.memoryBytes,512*1048576);
 const r=resolveLimits({memoryBytes:4*1073741824,cpus:0.5,timeoutMs:60000},config);assert.equal(r.limits.memoryBytes,1073741824);assert.equal(r.limits.cpus,0.5);assert.equal(r.limits.timeoutMs,20000);assert.deepEqual(r.clamped,['memoryBytes','timeoutMs']);
 assert.deepEqual(resolveLimits(undefined,config).limits,config.defaults);
 for(const bad of [null,[],'x',{unknown:1},{memoryBytes:'1g'},{memoryBytes:1.5},{memoryBytes:1},{cpus:0},{cpus:0.001},{pids:-1},{timeoutMs:NaN},{__proto__:{cpus:1}}])assert.throws(()=>resolveLimits(bad,config),/resource limit/i,JSON.stringify(bad));
 assert.throws(()=>resourceConfig({maximums:{pids:hardMaximums.pids+1}}),/hard limit/);assert.throws(()=>resourceConfig({defaults:{pids:100},maximums:{pids:50}}),/exceeds maximum/);
 assert.equal(resourceConfig({hostCpus:2}).maximums.cpus,2);assert.equal(resourceConfig({hostCpus:1,defaults:{cpus:0.5}}).defaults.cpus,0.5);
 assert.deepEqual(Object.keys(config.maximums),limitKeys);assert.ok(Object.isFrozen(r.limits));
});
test('command and install containers pass the audit; forbidden options fail closed',()=>{
 const limits={...defaultLimits,memoryBytes:64*1048576,pids:16,workBytes:4*1048576};
 const run=containerArgs({name:'r',source:'/tmp/s',image:'node:22-bookworm-slim',program:'node',args:['--privileged','-v','/:/host'],limits,labels:{scope:'t',instance:'i',createdAt:1}});
 assert.equal(value(run,'--memory'),'64m');assert.equal(value(run,'--pids-limit'),'16');assert.ok(run.includes('/work:rw,nosuid,nodev,size=4m,mode=1777'));assert.deepEqual(run.slice(-3),['--privileged','-v','/:/host']);
 const install=installArgs({name:'i',manifest:'/tmp/m',output:'/tmp/o',image:'node:22',detected:{ecosystem:'npm',lockfile:'package-lock.json'},user:'1000:1000',memory:'1g',installBytes:'256m'});
 assert.equal(value(install,'--network'),'bridge');assert.equal(value(install,'--memory'),'1024m');assert.equal(value(install,'--memory-swap'),'1024m');assert.ok(install.includes('/install:rw,nosuid,nodev,size=256m,mode=1777'));
 const options=run.slice(1,run.indexOf('node:22-bookworm-slim'));assert.equal(auditOptions(options),true);
 const swap=(from,to)=>options.map((x,i)=>i===options.indexOf(from)+1?to:x);
 for(const bad of [[...options,'--privileged'],[...options,'--cap-add','SYS_ADMIN'],[...options,'-v','/:/host'],[...options,'--network=host'],[...options,'--mount','type=bind,source=/var/run/docker.sock,target=/snapshot,readonly'],[...options,'--mount','type=bind,source=/etc,target=/deps'],[...options,'--security-opt','seccomp=unconfined'],swap('--memory-swap','-1'),swap('--user','0:0'),swap('--cap-drop','NET_RAW'),options.filter(x=>x!=='--read-only'),options.filter(x=>x!=='--init'),[...options,'--tmpfs','/etc:rw']])assert.throws(()=>auditOptions(bad),/audit failed/);
 assert.throws(()=>installArgs({name:'i',manifest:'/tmp/m',output:'/tmp/o',image:'node:22',detected:{ecosystem:'npm',lockfile:'x'},user:'0:0'}),/non-root/);
});
