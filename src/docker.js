import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {snapshot,stage} from './snapshot.js';
import {detectDependencies,directoryReader,filesReader,publicPlan,cacheKey,dependencyCache,installScript,dependencyLimits} from './dependencies.js';
import {artifactStore,validateArtifactPaths,streamLimit,outsideOf} from './artifacts.js';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {isolationArgs,auditOptions,resourceConfig,resolveLimits,parseDockerBytes,defaultLimits,hardMaximums,validScope,ISOLATION_PROFILE,LABEL,SANDBOX_USER} from './isolation.js';
import {engineStats,startSampler,measurement} from './metering.js';
import {createReceiptSigner,canonicalJson} from './receipts.js';
const DEFAULT_IMAGE='node:22-bookworm-slim';
const DEFAULT_SOCKET='unix:///var/run/docker.sock';
const maxOutput=24000;
const MiB=1048576;
export const runnerVersion='0.5.0';
export function commandArgs(program,args){
 if(typeof program!=='string'||!/^\w[\w.-]{0,127}$/.test(program)||!Array.isArray(args)||args.length>100||args.some(x=>typeof x!=='string'||x.length>8192||x.includes('\0')))throw Error('Invalid command.');
 return [program,...args];
}
function imageName(image){if(typeof image!=='string'||!/^([a-zA-Z0-9][a-zA-Z0-9._:/-]*)(?:@sha256:[a-f0-9]{64})?$/.test(image)||image.length>256)throw Error('Invalid trusted image reference.');return image;}
const mountable=p=>{if(typeof p!=='string'||!path.isAbsolute(p)||/[,\n\0]/.test(p))throw Error('Unsupported mount path.');return p;};
// Fixed bootstrap: the only variable inputs are validated argv (after "$@") and newline-separated validated export paths.
function bootstrap({dependencies,exporting}){
 let prepare='cp -R /snapshot/. /work/';
 if(dependencies?.ecosystem==='npm')prepare+=' && ln -s /deps/node_modules /work/node_modules'+(dependencies.linkLockfile?' && ln -s /deps/'+dependencies.lockfile+' /work/'+dependencies.lockfile:'');
 if(!exporting)return prepare+' && exec "$@"';
 return prepare+' || exit 125\n"$@" 1>&2\ncode=$?\nset -f\nIFS=\'\n\'\ntar -cf - --format=ustar -C /work -- $STARTED_EXPORT || echo "started: artifact export incomplete" 1>&2\nexit $code';
}
// Command phase: isolation profile from isolationArgs, plus only the disposable staged copy (and an optional
// read-only reviewed dependency cache). The option list is audited before the image; argv after it is never parsed.
export function containerArgs({name,source,image,program,args,dependencies,exportPaths,limits=defaultLimits,labels={}}){
 if(typeof source!=='string'||source.includes(',')||source.includes('\n'))throw Error('Unsupported staging path.');
 const deps=dependencies?['--mount','type=bind,source='+mountable(dependencies.path)+',target=/deps,readonly',...(dependencies.ecosystem==='pip'?['--env','PYTHONPATH=/deps/python']:[])]:[];
 const exporting=Array.isArray(exportPaths)&&exportPaths.length>0;
 if(exporting)validateArtifactPaths(exportPaths);
 const options=[...isolationArgs({...labels,name,limits,network:'none',user:SANDBOX_USER,phase:'command',work:{path:'/work',bytes:limits.workBytes}}),
 '--mount','type=bind,source='+source+',target=/snapshot,readonly',...deps,...(exporting?['--env','STARTED_EXPORT='+exportPaths.join('\n')]:[]),'--workdir','/work','--entrypoint','/bin/sh'];
 auditOptions(options);
 return ['create',...options,imageName(image),'-c',bootstrap({dependencies,exporting}),'started',...commandArgs(program,args)];
}
const hostCpus=()=>os.availableParallelism?.()??os.cpus().length;
export function installLimits({memory='2g',installBytes='1g',timeoutMs=300000}={}){
 return Object.freeze({...defaultLimits,cpus:Math.min(2,hostCpus()),memoryBytes:parseDockerBytes(memory),pids:256,nofile:4096,nproc:1024,tmpBytes:512*MiB,workBytes:parseDockerBytes(installBytes),outputBytes:8*MiB,timeoutMs});
}
// The install phase gets network access but no source: only the manifest and lockfile, with lifecycle scripts disabled.
export function installArgs({name,manifest,output,image,detected,user,caFile,registry,memory='2g',installBytes='1g',labels={}}){
 const ca=caFile?['--mount','type=bind,source='+mountable(caFile)+',target=/etc/started/ca.pem,readonly','--env','NODE_EXTRA_CA_CERTS=/etc/started/ca.pem','--env','npm_config_cafile=/etc/started/ca.pem','--env','PIP_CERT=/etc/started/ca.pem','--env','SSL_CERT_FILE=/etc/started/ca.pem']:[];
 if(registry!==undefined&&(typeof registry!=='string'||!/^https:\/\/[^\s,]+$/.test(registry)))throw Error('Registry must be an https URL.');
 const limits=installLimits({memory,installBytes});
 const options=[...isolationArgs({...labels,name,limits,network:'bridge',user,phase:'install',work:{path:'/install',bytes:limits.workBytes}}),
 '--mount','type=bind,source='+mountable(manifest)+',target=/manifest,readonly','--mount','type=bind,source='+mountable(output)+',target=/out',...ca,
 ...(registry?['--env','npm_config_registry='+registry,'--env','PIP_INDEX_URL='+registry]:[]),'--workdir','/install','--entrypoint','/bin/sh'];
 auditOptions(options);
 return ['create',...options,imageName(image),'-c',installScript(detected)];
}
// Spawns the Docker CLI without a shell. outputLimit counts command output bytes (stdout+stderr, or stderr when stdout
// carries the artifact stream); crossing it calls onOutputLimit once, or kills the attach client when unsupervised.
function dockerCall(binary,socket,args,{timeoutMs=10000,signal,split=false,stdoutLimit=0,outputLimit,onOutputLimit}={}){
 return new Promise((resolve,reject)=>{
  signal?.throwIfAborted();const child=spawn(binary,['--host',socket,...args],{shell:false,stdio:['ignore','pipe','pipe'],windowsHide:true,cwd:'/',env:{PATH:process.env.PATH||'/usr/bin:/bin',HOME:process.env.HOME||'/tmp',LANG:'C'}});
  let output='',timedOut=false,aborted=false,stdoutBytes=0,overflow=false,outputBytes=0,outputLimited=false;const chunks=[];
  const counted=b=>{outputBytes+=b.length;if(outputLimit!==undefined&&!outputLimited&&outputBytes>outputLimit){outputLimited=true;if(onOutputLimit)onOutputLimit();else child.kill('SIGKILL');}};
  const append=b=>{counted(b);output=(output+b.toString()).slice(-maxOutput);};
  const collect=b=>{if(overflow)return;stdoutBytes+=b.length;if(stdoutBytes>stdoutLimit){overflow=true;chunks.length=0;return;}chunks.push(b);};
  const kill=()=>{aborted=true;child.kill('SIGKILL');};
  const timer=setTimeout(()=>{timedOut=true;child.kill('SIGKILL');},timeoutMs);
  signal?.addEventListener('abort',kill,{once:true});if(signal?.aborted)kill();
  const cleanup=()=>{clearTimeout(timer);signal?.removeEventListener('abort',kill);};
  child.stdout.on('data',split?collect:append);child.stderr.on('data',append);
  child.on('error',e=>{cleanup();reject(Error('Docker executor unavailable: '+e.message));});
  child.on('close',(code,signal)=>{cleanup();resolve({code,signal,timedOut,aborted,output,outputBytes,outputLimited,...(split?{stdout:Buffer.concat(chunks),overflow}:{})});});
 });
}
export function dockerClient({binary='docker',socket=DEFAULT_SOCKET}={}){
 if(binary!=='docker'&&(typeof binary!=='string'||!path.isAbsolute(binary)||/[\0\n]/.test(binary)))throw Error('Docker binary must be "docker" or an absolute path.');
 if(typeof socket!=='string'||!/^unix:\/\/\/[^\s\0,]+$/.test(socket))throw Error('Docker socket must be a unix:// path.');
 return (args,options)=>dockerCall(binary,socket,args,options);
}
function success(result,operation){if(result.code!==0||result.timedOut||result.aborted)throw Error('Docker '+operation+' failed: '+result.output.slice(-1000));}
const sameUser=()=>typeof process.getuid==='function'&&process.getuid()!==0?process.getuid()+':'+process.getgid():'65532:65532';
const sha=s=>createHash('sha256').update(s).digest('hex');
const confirmed=(state,execution)=>state&&state.Status==='exited'&&state.Running===false&&Number.isInteger(state.ExitCode)&&state.ExitCode>=0&&!state.Error&&execution.code===state.ExitCode;
const subjectRe=/^[A-Za-z0-9:._\/-]{1,200}$/;
function receiptRequest(r){
 if(r===undefined)return {};
 if(!r||typeof r!=='object'||Array.isArray(r)||Object.keys(r).some(k=>!['session','subject','commandIndex'].includes(k))||r.session!==undefined&&(typeof r.session!=='string'||!subjectRe.test(r.session))||r.subject!==undefined&&(typeof r.subject!=='string'||!subjectRe.test(r.subject))||r.commandIndex!==undefined&&(!Number.isSafeInteger(r.commandIndex)||r.commandIndex<0||r.commandIndex>1e6))throw Error('Invalid receipt binding.');
 return r;
}
// invoke runs create/start/inspect/rm. control (kill, ps) and stats (Engine API samples) supervise a running command.
// With the default Docker client all three are wired; an injected invoke without control keeps the 0.4 unsupervised contract.
export function createDockerRunner({image=DEFAULT_IMAGE,invoke,control,stats,docker,timeoutMs,resources,receipts,scope='default',sampleMs=200,orphanAgeMs=3600000,dependencies,artifactDir}={}){
 imageName(image);if(timeoutMs!==undefined&&(!Number.isInteger(timeoutMs)||timeoutMs<100||timeoutMs>120000))throw Error('Invalid command timeout.');
 if(!validScope(scope)||!Number.isInteger(sampleMs)||sampleMs<50||sampleMs>5000||!Number.isSafeInteger(orphanAgeMs)||orphanAgeMs<60000)throw Error('Invalid runner supervision settings.');
 if(resources!==undefined&&(!resources||typeof resources!=='object'||Array.isArray(resources)||Object.keys(resources).some(k=>!['defaults','maximums'].includes(k))))throw Error('Invalid resource configuration.');
 const config=resourceConfig({defaults:{...(timeoutMs!==undefined?{timeoutMs}:{}),...resources?.defaults},maximums:resources?.maximums});
 if(invoke===undefined){const client=dockerClient(docker);invoke=client;control??=client;if(stats===undefined)stats=engineStats({socketPath:(docker?.socket??DEFAULT_SOCKET).slice('unix://'.length)});}
 else if(typeof invoke!=='function'||docker!==undefined)throw Error('Pass either invoke or docker, not both.');
 if(control!=null&&typeof control!=='function'||stats!=null&&typeof stats!=='function')throw Error('Invalid supervision channel.');
 const signer=receipts===undefined?null:createReceiptSigner(receipts);
 const installTimeoutMs=dependencies?.installTimeoutMs??300000;
 if(dependencies!==undefined&&(!dependencies||typeof dependencies!=='object'||!Number.isInteger(installTimeoutMs)||installTimeoutMs<1000||installTimeoutMs>1800000))throw Error('Invalid dependency configuration.');
 const cache=dependencies?dependencyCache(dependencies.cacheDir):null,store=artifactDir!==undefined?artifactStore(artifactDir):null;
 if(dependencies?.caFile!==undefined)mountable(dependencies.caFile);
 if(dependencies)installLimits(dependencies);
 const instance=randomUUID(),live=new Set();let active=false,sequence=0;
 async function inspect(name){const r=await invoke(['inspect','--format','{{json .State}}',name],{timeoutMs:5000});success(r,'inspect');try{return JSON.parse(r.output);}catch{throw Error('Docker returned invalid execution evidence.');}}
 async function lifecycle(argsFor,{signal,limits,timeoutMs:limit=limits.timeoutMs,split,stdoutLimit}){
  const name='started-'+randomUUID();let created=false,removed=false;
  const createArgs=argsFor(name,{scope,instance,createdAt:Date.now()});live.add(name);
  try{
   const setup=await invoke(createArgs,{signal,timeoutMs:15000});success(setup,'create');created=true;
   const t0=performance.now();
   if(!control){
    const execution=await invoke(['start','--attach',name],{signal,timeoutMs:limit,split,stdoutLimit});const hostWallMs=performance.now()-t0;
    if(execution.aborted||signal?.aborted)throw Error('Sandbox command cancelled.');
    if(execution.timedOut)return {execution,state:null,hostWallMs,timedOut:true,signal:'SIGKILL'};
    const state=await inspect(name);if(!confirmed(state,execution))throw Error('Docker command did not produce confirmed exit evidence.');
    return {execution,state,hostWallMs};
   }
   // Supervised: the runner owns the deadline. SIGTERM, then docker kill (SIGKILL), then forced removal, each after the grace period.
   const sampler=stats?startSampler(stats,name,{intervalMs:sampleMs}):null;let sample=null;
   let reason=null,escalation=null,sent=null,done=false;
   const attach=invoke(['start','--attach',name],{timeoutMs:limit+3*limits.killGraceMs+15000,split,stdoutLimit,outputLimit:limits.outputBytes,onOutputLimit:()=>stop('output_limit')});
   const finished=attach.then(()=>{done=true;},()=>{done=true;});
   const settled=ms=>done?Promise.resolve(true):new Promise(r=>{const t=setTimeout(()=>r(done),ms);finished.then(()=>{clearTimeout(t);r(true);});});
   const step=async a=>{try{return (await control(a,{timeoutMs:10000})).code===0;}catch{return false;}};
   function stop(why){reason??=why;return escalation??=(async()=>{
    sent='SIGTERM';await step(['kill','--signal','SIGTERM',name]);if(await settled(limits.killGraceMs))return;
    sent='SIGKILL';await step(['kill','--signal','SIGKILL',name]);if(await settled(limits.killGraceMs))return;
    if(await step(['rm','--force','--volumes',name]))removed=true;await settled(limits.killGraceMs);
   })();}
   const deadline=setTimeout(()=>stop('timeout'),limit),onAbort=()=>stop('cancelled');
   signal?.addEventListener('abort',onAbort,{once:true});if(signal?.aborted)onAbort();
   let execution;
   try{execution=await attach;await escalation;}
   finally{clearTimeout(deadline);signal?.removeEventListener('abort',onAbort);sample=sampler?await sampler.stop():null;}
   const hostWallMs=performance.now()-t0;
   if(reason==='cancelled'||signal?.aborted)throw Error('Sandbox command cancelled.');
   if(!reason&&(execution.timedOut||execution.aborted))reason='timeout';
   if(!reason){const state=await inspect(name);if(!confirmed(state,execution))throw Error('Docker command did not produce confirmed exit evidence.');return {execution,state,hostWallMs,sample};}
   let state=null;if(!removed)try{state=await inspect(name);}catch{}
   return {execution,state,hostWallMs,sample,timedOut:reason==='timeout',outputLimited:reason==='output_limit',signal:sent??'SIGKILL'};
  }finally{
   if(!removed){
    const cleanup=await invoke(['rm','--force','--volumes',name],{timeoutMs:10000});
    if(cleanup.code!==0&&(created||!cleanup.output.includes('No such container')))throw Error('Container cleanup failed; inspect '+name+' before continuing.');
   }
   live.delete(name);
  }
 }
 // Removes this scope's labeled containers older than olderThanMs that this instance is not running (crash leftovers).
 async function reap({olderThanMs=orphanAgeMs,now=Date.now()}={}){
  if(!Number.isSafeInteger(olderThanMs)||olderThanMs<0)throw Error('Invalid orphan age.');
  const call=control??invoke,listed=await call(['ps','--all','--no-trunc','--filter','label='+LABEL+'.scope='+scope,'--format','{{json .}}'],{timeoutMs:10000,split:true,stdoutLimit:MiB});
  success(listed,'ps');if(listed.overflow)throw Error('Docker container listing too large.');
  const removed=[],failed=[];let kept=0;
  for(const line of (listed.stdout??Buffer.alloc(0)).toString('utf8').split('\n').filter(Boolean).slice(0,1000)){
   let row;try{row=JSON.parse(line);}catch{continue;}
   const name=row?.Names,labels=Object.fromEntries(String(row?.Labels??'').split(',').map(p=>{const i=p.indexOf('=');return i<0?[p,'']:[p.slice(0,i),p.slice(i+1)];}));
   const created=Number(labels[LABEL+'.created']);
   if(typeof name!=='string'||!/^started-[a-f0-9-]{36}$/.test(name)||labels[LABEL+'.scope']!==scope||!Number.isSafeInteger(created)||live.has(name)||now-created<olderThanMs){kept++;continue;}
   const r=await call(['rm','--force','--volumes',name],{timeoutMs:10000});(r.code===0?removed:failed).push(name);
  }
  return {removed,failed,kept};
 }
 async function resolveDependencies(detected,approved){
  if(!cache){if(approved&&approved.install!=='unsupported')throw Error('Dependency phase is not configured for this runner.');return null;}
  if(!detected||detected.unsupported){if(approved!==undefined&&(detected?.unsupported?(approved?.install!=='unsupported'||approved.reason!==detected.unsupported):approved!==null))throw Error('Dependency manifest changed since review.');return null;}
  const key=cacheKey(detected,image);
  if(approved!==undefined&&(!approved||!['network','cached'].includes(approved.install)||approved.key!==key))throw Error('Dependency manifest changed since review.');
  return {detected,key,cached:await cache.has(key)};
 }
 async function install(resolved,{signal}){
  const {detected,key}=resolved,manifest=await stage(detected.files,{fileBytes:dependencyLimits.lockBytes,bytes:dependencyLimits.manifestBytes+dependencyLimits.lockBytes}),user=sameUser();
  let output;
  try{
   output=await cache.begin();
   if(user==='65532:65532')await fs.chmod(output,0o777);
   const limits=installLimits({memory:dependencies.memory,installBytes:dependencies.installBytes,timeoutMs:installTimeoutMs});
   const r=await lifecycle((name,labels)=>installArgs({name,manifest:manifest.source,output,image,detected,user,caFile:dependencies.caFile,registry:dependencies.registry,memory:dependencies.memory,installBytes:dependencies.installBytes,labels}),{signal,limits});
   if(r.timedOut)throw Error('Dependency installation timed out.');
   if(r.outputLimited)throw Error('Dependency installation output limit exceeded.');
   if(r.state.ExitCode!==0)throw Error('Dependency installation failed (exit '+r.state.ExitCode+'): '+r.execution.output.slice(-2000));
   await fs.chmod(output,0o700);
   const location=await cache.commit(output,key,{ecosystem:detected.ecosystem,lockHash:detected.lockHash,image});
   return {location,usage:measurement({state:r.state,hostWallMs:r.hostWallMs,sample:r.sample,outputBytes:r.execution.outputBytes,timedOut:false,outputLimited:false}),limits};
  }catch(e){if(output)await cache.discard(output);throw e;}
  finally{await manifest.cleanup();}
 }
 async function run({files,program,args,signal,detected,plan:approved,artifacts,workspace,limits:requested,receipt}){
  if(active)throw Error('Runner busy; retry after current command.');active=true;
  let staged;
  try{
   commandArgs(program,args);signal?.throwIfAborted();
   const {limits,clamped}=resolveLimits(requested,config),binding=receiptRequest(receipt);
   const exportPaths=artifacts===undefined?null:validateArtifactPaths(artifacts);
   if(exportPaths&&!store)throw Error('Artifact export is not configured for this runner.');
   if(workspace&&cache)await outsideOf(cache.dir,workspace);
   if(workspace&&exportPaths)await outsideOf(store.dir,workspace);
   const resolved=await resolveDependencies(detected===undefined&&cache?await detectDependencies(filesReader(files)):detected,approved);let dependencies=null,depEvidence,installed=null;
   if(resolved){
    let location=resolved.cached?cache.location(resolved.key):null;
    if(!location){
     if(approved?.install!=='network')throw Error(approved?'Dependency cache missing since review; review the install again.':'Dependency installation requires an approved plan.');
     installed=await install(resolved,{signal});location=installed.location;
    }
    const lock=resolved.detected.lockfile,linkLockfile=resolved.detected.ecosystem==='npm';
    if(linkLockfile&&Object.hasOwn(files,lock)){files={...files};delete files[lock];}
    dependencies={ecosystem:resolved.detected.ecosystem,path:location,lockfile:lock,linkLockfile};
    depEvidence={ecosystem:resolved.detected.ecosystem,lockHash:resolved.detected.lockHash,cache:resolved.cached?'hit':'installed',...(installed?{usage:installed.usage}:{})};
   }
   signal?.throwIfAborted();staged=await stage(files);signal?.throwIfAborted();
   const r=await lifecycle((name,labels)=>containerArgs({name,source:staged.source,image,program,args,dependencies,exportPaths,limits,labels}),{signal,limits,split:Boolean(exportPaths),stdoutLimit:streamLimit});
   const {execution,state}=r,terminated=Boolean(r.timedOut||r.outputLimited);
   const usage=measurement({state,hostWallMs:r.hostWallMs,sample:r.sample,outputBytes:execution.outputBytes,timedOut:r.timedOut,outputLimited:r.outputLimited});
   const index=++sequence,code=terminated?null:state.ExitCode;
   const metered={usage,limits,...(clamped.length?{clampedLimits:clamped}:{}),isolation:ISOLATION_PROFILE};
   if(signer)metered.receipt=signer.sign({
    runner:{version:runnerVersion,backend:'docker-snapshot',profile:ISOLATION_PROFILE,instance,scope},
    binding:{session:binding.session??instance,commandIndex:binding.commandIndex??index-1,sequence:index,subject:binding.subject??null},
    command:{argvSha256:sha(canonicalJson([program,...args])),exitCode:code,timedOut:Boolean(r.timedOut),outputLimited:Boolean(r.outputLimited),signal:terminated?r.signal:null},
    limits:{...limits},clampedLimits:[...clamped],usage,install:installed?{usage:installed.usage,limits:{...installed.limits}}:null,
    container:{startedAt:typeof state?.StartedAt==='string'?state.StartedAt.slice(0,40):null,finishedAt:typeof state?.FinishedAt==='string'?state.FinishedAt.slice(0,40):null}
   });
   const extra={...(depEvidence?{dependencies:depEvidence}:{}),...metered};
   if(terminated)return {code:null,signal:r.signal,timedOut:Boolean(r.timedOut),...(r.outputLimited?{outputLimited:true}:{}),output:execution.output,backend:'docker-snapshot',...extra,...(exportPaths?{artifacts:{error:r.timedOut?'Command timed out; nothing exported.':'Command output limit exceeded; nothing exported.'}}:{})};
   if(exportPaths){
    try{
     if(execution.overflow)throw Error('Artifact export exceeds 32 MiB.');
     extra.artifacts=await store.write(execution.stdout,exportPaths,{workspace,command:{program,args,exitCode:state.ExitCode}});
    }catch(e){extra.artifacts={error:String(e.message).slice(0,500)};}
   }
   return {code:state.ExitCode,signal:null,timedOut:false,output:execution.output,backend:'docker-snapshot',...extra};
  }finally{try{await staged?.cleanup();}finally{active=false;}}
 }
 const runFiles=({files,program,args,signal,plan,artifacts,limits,receipt})=>run({files,program,args,signal,plan,artifacts,limits,receipt});
 async function plan({cwd,files,signal}={}){
  if(!cache)return null;signal?.throwIfAborted();
  if(cwd)await outsideOf(cache.dir,cwd);
  const read=files?filesReader(files):directoryReader(await fs.realpath(cwd));
  const detected=await detectDependencies(read);if(!detected)return null;
  if(detected.unsupported)return publicPlan(detected,image);
  return publicPlan(detected,image,await cache.has(cacheKey(detected,image))?'cached':'network');
 }
 async function execute({program,args,cwd,signal,plan:approved,artifacts,limits,receipt}){
  commandArgs(program,args);resolveLimits(limits,config);receiptRequest(receipt);const root=await fs.realpath(cwd);
  let exclude,detected;
  if(cache){await outsideOf(cache.dir,root);detected=await detectDependencies(directoryReader(root));if(detected?.ecosystem==='npm')exclude=new Set([detected.lockfile]);}
  const snap=await snapshot(root,{signal,exclude});
  // Bind the install plan to the captured manifest, not a second live read.
  if(detected?.ecosystem&&snap.files[detected.manifest]!==detected.files[detected.manifest])throw Error('Dependency manifest changed during snapshot.');
  if(cache&&!detected?.ecosystem){const captured=await detectDependencies(filesReader(snap.files));if(JSON.stringify(captured)!==JSON.stringify(detected))throw Error('Dependency manifest changed during snapshot.');}
  const r=await run({files:snap.files,program,args,signal,detected,plan:approved,artifacts,workspace:root,limits,receipt});
  return {...r,snapshot:{files:snap.count,excluded:snap.excluded,bytes:snap.bytes}};
 }
 const limitsView=()=>({defaults:{...config.defaults},maximums:{...config.maximums},hardMaximums:{...hardMaximums},profile:ISOLATION_PROFILE});
 const capabilities=Object.freeze({artifacts:Boolean(store),dependencies:Boolean(cache),limits:true,receipts:Boolean(signer),supervised:Boolean(control),stats:Boolean(stats),isolation:ISOLATION_PROFILE});
 execute.plan=plan;execute.capabilities=capabilities;
 return {runFiles,execute,plan,capabilities,readArtifact:store?store.read:undefined,limits:limitsView,resolveLimits:request=>resolveLimits(request,config),reap,receiptKeyId:signer?.keyId,scope};
}
