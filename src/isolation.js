import os from 'node:os';
// Enforced container isolation profile and validated resource policy. Every container the runner creates is
// built here, so the security-relevant flags live in one unit-testable function and fail closed on audit.
export const ISOLATION_PROFILE='started-docker-hardened/1';
export const SANDBOX_USER='65532:65532';
export const LABEL='dev.started.runner';
const MiB=1048576,GiB=1024*MiB;
// key: [minimum, default, hard maximum, integer]
const spec=Object.freeze({
 cpus:[0.05,1,64,false],
 memoryBytes:[16*MiB,512*MiB,64*GiB,true],
 pids:[8,64,4096,true],
 nofile:[64,1024,65536,true],
 nproc:[16,512,16384,true],
 tmpBytes:[MiB,64*MiB,8*GiB,true],
 workBytes:[MiB,128*MiB,16*GiB,true],
 timeoutMs:[100,30000,120000,true],
 outputBytes:[1024,MiB,64*MiB,true],
 killGraceMs:[100,2000,30000,true]
});
export const limitKeys=Object.freeze(Object.keys(spec));
export const hardMaximums=Object.freeze(Object.fromEntries(limitKeys.map(k=>[k,spec[k][2]])));
export const defaultLimits=Object.freeze(Object.fromEntries(limitKeys.map(k=>[k,spec[k][1]])));
const plain=v=>v!==null&&typeof v==='object'&&!Array.isArray(v)&&Object.getPrototypeOf(v)===Object.prototype;
function value(key,v){
 const s=spec[key];if(!s)throw Error('Unknown resource limit: '+String(key).slice(0,40)+'.');
 if(typeof v!=='number'||!Number.isFinite(v)||v<s[0]||(s[3]?!Number.isSafeInteger(v):Math.round(v*100)!==v*100))throw Error('Invalid resource limit: '+key+'.');
 return v;
}
function partial(input,label){
 if(input===undefined)return {};
 if(!plain(input))throw Error('Invalid '+label+'.');
 const out={};for(const [k,v] of Object.entries(input))out[k]=value(k,v);return out;
}
// Operator configuration: maximums can only lower the compiled hard maximums; defaults must fit the maximums.
export function resourceConfig({defaults,maximums,hostCpus=os.availableParallelism?.()??os.cpus().length}={}){
 const explicit=partial(defaults,'resource defaults'),max={...hardMaximums,...partial(maximums,'resource maximums')},def={...defaultLimits};
 // Built-in defaults follow a lowered maximum; an explicit default above its maximum is a configuration error.
 for(const k of limitKeys)def[k]=Object.hasOwn(explicit,k)?explicit[k]:Math.min(def[k],max[k]);
 if(!Number.isSafeInteger(hostCpus)||hostCpus<1)throw Error('Invalid host CPU count.');
 for(const k of limitKeys){if(max[k]>hardMaximums[k])throw Error('Resource maximum exceeds hard limit: '+k+'.');if(def[k]>max[k])throw Error('Resource default exceeds maximum: '+k+'.');}
 // Docker rejects --cpus above the host's CPU count; an unsatisfiable maximum is lowered rather than failing at create.
 if(max.cpus>hostCpus)max.cpus=hostCpus;if(def.cpus>max.cpus)def.cpus=max.cpus;
 return Object.freeze({defaults:Object.freeze(def),maximums:Object.freeze(max)});
}
// Per-command request: unknown keys and invalid values are rejected; values above the maximum are clamped and reported.
export function resolveLimits(request,config=resourceConfig()){
 const asked=partial(request,'resource limits'),limits={...config.defaults},clamped=[];
 for(const [k,v] of Object.entries(asked)){if(v>config.maximums[k]){limits[k]=config.maximums[k];clamped.push(k);}else limits[k]=v;}
 return {limits:Object.freeze(limits),clamped:Object.freeze(clamped.sort())};
}
export function dockerBytes(n){if(!Number.isSafeInteger(n)||n<1)throw Error('Invalid byte size.');return n%MiB===0?n/MiB+'m':String(n);}
export function parseDockerBytes(s){const m=typeof s==='string'&&/^(\d{1,7})([mg])$/.exec(s);if(!m)throw Error('Invalid install resource limit.');return Number(m[1])*(m[2]==='g'?GiB:MiB);}
const nameRe=/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/,scopeRe=/^[a-z0-9][a-z0-9_.-]{0,62}$/,userRe=/^(\d{1,10}):(\d{1,10})$/;
export const validScope=s=>typeof s==='string'&&scopeRe.test(s);
// The only producer of security and resource flags. network:'bridge' is reserved for the reviewed dependency install.
export function isolationArgs({name,limits,network='none',user=SANDBOX_USER,scope='default',phase='command',instance='-',createdAt=Date.now(),work}){
 if(typeof name!=='string'||!nameRe.test(name))throw Error('Invalid container name.');
 if(!['none','bridge'].includes(network)||!['command','install'].includes(phase)||network==='bridge'&&phase!=='install')throw Error('Invalid network policy.');
 const u=userRe.exec(user??'');if(!u||Number(u[1])===0||Number(u[2])===0)throw Error('Sandbox user must be a non-root numeric uid:gid.');
 if(!validScope(scope)||typeof instance!=='string'||!/^[a-zA-Z0-9-]{1,64}$/.test(instance)||!Number.isSafeInteger(createdAt)||createdAt<0)throw Error('Invalid container labels.');
 if(!limits||typeof limits!=='object')throw Error('Resource limits required.');
 for(const k of ['cpus','memoryBytes','pids','nofile','nproc','tmpBytes'])value(k,limits[k]);
 const memory=dockerBytes(limits.memoryBytes);
 return ['--name',name,
  '--label',LABEL+'=preview','--label',LABEL+'.scope='+scope,'--label',LABEL+'.phase='+phase,'--label',LABEL+'.instance='+instance,'--label',LABEL+'.created='+createdAt,'--label',LABEL+'.profile='+ISOLATION_PROFILE,
  '--pull','never','--read-only','--cap-drop','ALL','--security-opt','no-new-privileges:true','--init','--no-healthcheck','--log-driver','none','--ipc','private',
  '--network',network,'--user',user,
  '--pids-limit',String(limits.pids),'--memory',memory,'--memory-swap',memory,'--cpus',String(limits.cpus),
  '--ulimit','nofile='+limits.nofile+':'+limits.nofile,
  // RLIMIT_NPROC counts every task of the uid on the host, so it is applied only to the dedicated sandbox uid.
  ...(user===SANDBOX_USER?['--ulimit','nproc='+limits.nproc+':'+limits.nproc]:[]),
  ...(work?['--tmpfs',work.path+':rw,nosuid,nodev,size='+dockerBytes(work.bytes)+',mode=1777']:[]),
  '--tmpfs','/tmp:rw,nosuid,nodev,noexec,size='+dockerBytes(limits.tmpBytes)+',mode=1777',
  '--env','HOME=/tmp','--env','TMPDIR=/tmp'];
}
const mountRe=/^type=bind,source=(\/[^,\n\0]+),target=(\/snapshot|\/deps|\/manifest|\/out|\/etc\/started\/ca\.pem)(,readonly)?$/;
const forbidden=new Set(['--privileged','--cap-add','--device','--device-cgroup-rule','-v','--volume','--volumes-from','--pid','--userns','--uts','--cgroup-parent','--security-opt=seccomp=unconfined','--gpus','--add-host','--dns','-p','--publish','-P','--publish-all','--link','--sysctl','--runtime','--group-add','--oom-kill-disable','--isolation']);
// Fail-closed audit of the option list (everything before the image). Command argv after the image is never inspected.
export function auditOptions(options){
 if(!Array.isArray(options)||options.some(o=>typeof o!=='string'))throw Error('Invalid container options.');
 const at=f=>{const i=options.indexOf(f);return i<0?undefined:options[i+1];},all=f=>options.flatMap((o,i)=>o===f?[options[i+1]]:[]);
 for(const o of options)if(forbidden.has(o)||/^--(?:privileged|cap-add|device|volume|pid|userns|network)=/.test(o))throw Error('Isolation audit failed: forbidden option.');
 const network=all('--network'),security=all('--security-opt');
 if(network.length!==1||!['none','bridge'].includes(network[0])||!options.includes('--read-only')||at('--cap-drop')!=='ALL'||security.length!==1||security[0]!=='no-new-privileges:true'||!options.includes('--init')||all('--user').length!==1||!userRe.test(at('--user'))||/^0:|:0$/.test(at('--user'))||!/^\d+$/.test(at('--pids-limit')??'')||!at('--memory')||at('--memory-swap')!==at('--memory')||!at('--cpus')||!all('--ulimit').some(u=>u.startsWith('nofile=')))throw Error('Isolation audit failed: required option missing.');
 for(const m of all('--mount')){const r=mountRe.exec(m);if(!r||/docker\.sock|^\/proc|^\/sys|^\/dev/.test(r[1])||r[1]==='/'||(r[2]!=='/out'&&!r[3]))throw Error('Isolation audit failed: unexpected mount.');}
 for(const t of all('--tmpfs'))if(!/^\/(?:tmp|work|install):rw,nosuid,nodev,/.test(t))throw Error('Isolation audit failed: unexpected tmpfs.');
 return true;
}
