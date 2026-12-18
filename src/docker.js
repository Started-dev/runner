import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {snapshot,stage} from './snapshot.js';
import {detectDependencies,directoryReader,filesReader,publicPlan,cacheKey,dependencyCache,installScript,dependencyLimits} from './dependencies.js';
import {artifactStore,validateArtifactPaths,streamLimit,outsideOf} from './artifacts.js';
const DEFAULT_IMAGE='node:22-bookworm-slim';
const socket='unix:///var/run/docker.sock';
const maxOutput=24000;
export const runnerVersion='0.4.0';
export function commandArgs(program,args){
 if(typeof program!=='string'||!/^\w[\w.-]{0,127}$/.test(program)||!Array.isArray(args)||args.length>100||args.some(x=>typeof x!=='string'||x.length>8192||x.includes('\0')))throw Error('Invalid command.');
 return [program,...args];
}
function imageName(image){if(typeof image!=='string'||!/^([a-zA-Z0-9][a-zA-Z0-9._:/-]*)(?:@sha256:[a-f0-9]{64})?$/.test(image)||image.length>256)throw Error('Invalid trusted image reference.');return image;}
const mountable=p=>{if(typeof p!=='string'||!path.isAbsolute(p)||/[,\n\0]/.test(p))throw Error('Unsupported mount path.');return p;};
const hardening=['--label','dev.started.runner=preview','--pull','never','--read-only','--cap-drop','ALL','--security-opt','no-new-privileges:true','--init','--no-healthcheck','--log-driver','none'];
// Fixed bootstrap: the only variable inputs are validated argv (after "$@") and newline-separated validated export paths.
function bootstrap({dependencies,exporting}){
 let prepare='cp -R /snapshot/. /work/';
 if(dependencies?.ecosystem==='npm')prepare+=' && ln -s /deps/node_modules /work/node_modules'+(dependencies.linkLockfile?' && ln -s /deps/'+dependencies.lockfile+' /work/'+dependencies.lockfile:'');
 if(!exporting)return prepare+' && exec "$@"';
 return prepare+' || exit 125\n"$@" 1>&2\ncode=$?\nset -f\nIFS=\'\n\'\ntar -cf - --format=ustar -C /work -- $STARTED_EXPORT || echo "started: artifact export incomplete" 1>&2\nexit $code';
}
export function containerArgs({name,source,image,program,args,dependencies,exportPaths}){
 if(source.includes(',')||source.includes('\n'))throw Error('Unsupported staging path.');
 const deps=dependencies?['--mount','type=bind,source='+mountable(dependencies.path)+',target=/deps,readonly',...(dependencies.ecosystem==='pip'?['--env','PYTHONPATH=/deps/python']:[])]:[];
 const exporting=Array.isArray(exportPaths)&&exportPaths.length>0;
 if(exporting)validateArtifactPaths(exportPaths);
 return ['create','--name',name,...hardening,'--network','none','--user','65532:65532','--pids-limit','64','--memory','512m','--memory-swap','512m','--cpus','1',
 '--mount','type=bind,source='+source+',target=/snapshot,readonly',...deps,'--tmpfs','/work:rw,nosuid,nodev,size=128m,mode=1777','--tmpfs','/tmp:rw,nosuid,nodev,size=64m,mode=1777','--env','HOME=/tmp','--env','TMPDIR=/tmp',...(exporting?['--env','STARTED_EXPORT='+exportPaths.join('\n')]:[]),'--workdir','/work',
 '--entrypoint','/bin/sh',imageName(image),'-c',bootstrap({dependencies,exporting}),'started',...commandArgs(program,args)];
}
// The install phase gets network access but no source: only the manifest and lockfile, with lifecycle scripts disabled.
export function installArgs({name,manifest,output,image,detected,user,caFile,registry,memory='2g',installBytes='1g'}){
 const ca=caFile?['--mount','type=bind,source='+mountable(caFile)+',target=/etc/started/ca.pem,readonly','--env','NODE_EXTRA_CA_CERTS=/etc/started/ca.pem','--env','npm_config_cafile=/etc/started/ca.pem','--env','PIP_CERT=/etc/started/ca.pem','--env','SSL_CERT_FILE=/etc/started/ca.pem']:[];
 if(registry!==undefined&&(typeof registry!=='string'||!/^https:\/\/[^\s,]+$/.test(registry)))throw Error('Registry must be an https URL.');
 if(!/^\d+[mg]$/.test(memory)||!/^\d+[mg]$/.test(installBytes))throw Error('Invalid install resource limit.');
 return ['create','--name',name,...hardening,'--network','bridge','--user',user,'--pids-limit','256','--memory',memory,'--memory-swap',memory,'--cpus','2',
 '--mount','type=bind,source='+mountable(manifest)+',target=/manifest,readonly','--mount','type=bind,source='+mountable(output)+',target=/out',...ca,
 '--tmpfs','/install:rw,nosuid,nodev,size='+installBytes+',mode=1777','--tmpfs','/tmp:rw,nosuid,nodev,size=512m,mode=1777','--env','HOME=/tmp','--env','TMPDIR=/tmp',...(registry?['--env','npm_config_registry='+registry,'--env','PIP_INDEX_URL='+registry]:[]),'--workdir','/install',
 '--entrypoint','/bin/sh',imageName(image),'-c',installScript(detected)];
}
function dockerCall(args,{timeoutMs=10000,signal,split=false,stdoutLimit=0}={}){
 return new Promise((resolve,reject)=>{
  signal?.throwIfAborted();const child=spawn('docker',['--host',socket,...args],{shell:false,stdio:['ignore','pipe','pipe'],windowsHide:true,cwd:'/',env:{PATH:process.env.PATH||'/usr/bin:/bin',HOME:process.env.HOME||'/tmp',LANG:'C'}});
  let output='',timedOut=false,aborted=false,stdoutBytes=0,overflow=false;const chunks=[];
  const append=b=>{output=(output+b.toString()).slice(-maxOutput);};
  const collect=b=>{if(overflow)return;stdoutBytes+=b.length;if(stdoutBytes>stdoutLimit){overflow=true;chunks.length=0;return;}chunks.push(b);};
  const kill=()=>{aborted=true;child.kill('SIGKILL');};
  const timer=setTimeout(()=>{timedOut=true;child.kill('SIGKILL');},timeoutMs);
  signal?.addEventListener('abort',kill,{once:true});if(signal?.aborted)kill();
  const cleanup=()=>{clearTimeout(timer);signal?.removeEventListener('abort',kill);};
  child.stdout.on('data',split?collect:append);child.stderr.on('data',append);
  child.on('error',e=>{cleanup();reject(Error('Docker executor unavailable: '+e.message));});
  child.on('close',(code,signal)=>{cleanup();resolve({code,signal,timedOut,aborted,output,...(split?{stdout:Buffer.concat(chunks),overflow}:{})});});
 });
}
function success(result,operation){if(result.code!==0||result.timedOut||result.aborted)throw Error('Docker '+operation+' failed: '+result.output.slice(-1000));}
const sameUser=()=>typeof process.getuid==='function'&&process.getuid()!==0?process.getuid()+':'+process.getgid():'65532:65532';
export function createDockerRunner({image=DEFAULT_IMAGE,invoke=dockerCall,timeoutMs=30000,dependencies,artifactDir}={}){
 imageName(image);if(!Number.isInteger(timeoutMs)||timeoutMs<100||timeoutMs>120000)throw Error('Invalid command timeout.');
 const installTimeoutMs=dependencies?.installTimeoutMs??300000;
 if(dependencies!==undefined&&(!dependencies||typeof dependencies!=='object'||!Number.isInteger(installTimeoutMs)||installTimeoutMs<1000||installTimeoutMs>1800000))throw Error('Invalid dependency configuration.');
 const cache=dependencies?dependencyCache(dependencies.cacheDir):null,store=artifactDir!==undefined?artifactStore(artifactDir):null;
 if(dependencies?.caFile!==undefined)mountable(dependencies.caFile);
 let active=false;
 async function lifecycle(argsFor,{signal,timeoutMs:limit,split,stdoutLimit}){
  const name='started-'+randomUUID();let created=false;
  try{
   const setup=await invoke(argsFor(name),{signal,timeoutMs:15000});success(setup,'create');created=true;
   const execution=await invoke(['start','--attach',name],{signal,timeoutMs:limit,split,stdoutLimit});
   if(execution.aborted||signal?.aborted)throw Error('Sandbox command cancelled.');
   if(execution.timedOut)return {execution,state:null};
   const inspected=await invoke(['inspect','--format','{{json .State}}',name],{signal,timeoutMs:5000});success(inspected,'inspect');
   let state;try{state=JSON.parse(inspected.output);}catch{throw Error('Docker returned invalid execution evidence.');}
   if(state.Status!=='exited'||state.Running!==false||!Number.isInteger(state.ExitCode)||state.ExitCode<0||state.Error||execution.code!==state.ExitCode)throw Error('Docker command did not produce confirmed exit evidence.');
   return {execution,state};
  }finally{
   const cleanup=await invoke(['rm','--force','--volumes',name],{timeoutMs:10000});
   if(cleanup.code!==0&&(created||!cleanup.output.includes('No such container')))throw Error('Container cleanup failed; inspect '+name+' before continuing.');
  }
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
   const {execution,state}=await lifecycle(name=>installArgs({name,manifest:manifest.source,output,image,detected,user,caFile:dependencies.caFile,registry:dependencies.registry,memory:dependencies.memory,installBytes:dependencies.installBytes}),{signal,timeoutMs:installTimeoutMs});
   if(!state)throw Error('Dependency installation timed out.');
   if(state.ExitCode!==0)throw Error('Dependency installation failed (exit '+state.ExitCode+'): '+execution.output.slice(-2000));
   await fs.chmod(output,0o700);
   return await cache.commit(output,key,{ecosystem:detected.ecosystem,lockHash:detected.lockHash,image});
  }catch(e){if(output)await cache.discard(output);throw e;}
  finally{await manifest.cleanup();}
 }
 async function run({files,program,args,signal,detected,plan:approved,artifacts,workspace}){
  if(active)throw Error('Runner busy; retry after current command.');active=true;
  let staged;
  try{
   commandArgs(program,args);signal?.throwIfAborted();
   const exportPaths=artifacts===undefined?null:validateArtifactPaths(artifacts);
   if(exportPaths&&!store)throw Error('Artifact export is not configured for this runner.');
   if(workspace&&cache)await outsideOf(cache.dir,workspace);
   if(workspace&&exportPaths)await outsideOf(store.dir,workspace);
   const resolved=await resolveDependencies(detected===undefined&&cache?await detectDependencies(filesReader(files)):detected,approved);let dependencies=null,depEvidence;
   if(resolved){
    let location=resolved.cached?cache.location(resolved.key):null;
    if(!location){
     if(approved?.install!=='network')throw Error(approved?'Dependency cache missing since review; review the install again.':'Dependency installation requires an approved plan.');
     location=await install(resolved,{signal});
    }
    const lock=resolved.detected.lockfile,linkLockfile=resolved.detected.ecosystem==='npm';
    if(linkLockfile&&Object.hasOwn(files,lock)){files={...files};delete files[lock];}
    dependencies={ecosystem:resolved.detected.ecosystem,path:location,lockfile:lock,linkLockfile};
    depEvidence={ecosystem:resolved.detected.ecosystem,lockHash:resolved.detected.lockHash,cache:resolved.cached?'hit':'installed'};
   }
   signal?.throwIfAborted();staged=await stage(files);signal?.throwIfAborted();
   const {execution,state}=await lifecycle(name=>containerArgs({name,source:staged.source,image,program,args,dependencies,exportPaths}),{signal,timeoutMs,split:Boolean(exportPaths),stdoutLimit:streamLimit});
   const extra={...(depEvidence?{dependencies:depEvidence}:{})};
   if(!state)return {code:null,signal:'SIGKILL',timedOut:true,output:execution.output,backend:'docker-snapshot',...extra,...(exportPaths?{artifacts:{error:'Command timed out; nothing exported.'}}:{})};
   if(exportPaths){
    try{
     if(execution.overflow)throw Error('Artifact export exceeds 32 MiB.');
     extra.artifacts=await store.write(execution.stdout,exportPaths,{workspace,command:{program,args,exitCode:state.ExitCode}});
    }catch(e){extra.artifacts={error:String(e.message).slice(0,500)};}
   }
   return {code:state.ExitCode,signal:null,timedOut:false,output:execution.output,backend:'docker-snapshot',...extra};
  }finally{try{await staged?.cleanup();}finally{active=false;}}
 }
 const runFiles=({files,program,args,signal,plan,artifacts})=>run({files,program,args,signal,plan,artifacts});
 async function plan({cwd,files,signal}={}){
  if(!cache)return null;signal?.throwIfAborted();
  if(cwd)await outsideOf(cache.dir,cwd);
  const read=files?filesReader(files):directoryReader(await fs.realpath(cwd));
  const detected=await detectDependencies(read);if(!detected)return null;
  if(detected.unsupported)return publicPlan(detected,image);
  return publicPlan(detected,image,await cache.has(cacheKey(detected,image))?'cached':'network');
 }
 async function execute({program,args,cwd,signal,plan:approved,artifacts}){
  commandArgs(program,args);const root=await fs.realpath(cwd);
  let exclude,detected;
  if(cache){await outsideOf(cache.dir,root);detected=await detectDependencies(directoryReader(root));if(detected?.ecosystem==='npm')exclude=new Set([detected.lockfile]);}
  const snap=await snapshot(root,{signal,exclude});
  // Bind the install plan to the captured manifest, not a second live read.
  if(detected?.ecosystem&&snap.files[detected.manifest]!==detected.files[detected.manifest])throw Error('Dependency manifest changed during snapshot.');
  if(cache&&!detected?.ecosystem){const captured=await detectDependencies(filesReader(snap.files));if(JSON.stringify(captured)!==JSON.stringify(detected))throw Error('Dependency manifest changed during snapshot.');}
  const r=await run({files:snap.files,program,args,signal,detected,plan:approved,artifacts,workspace:root});
  return {...r,snapshot:{files:snap.count,excluded:snap.excluded,bytes:snap.bytes}};
 }
 execute.plan=plan;execute.capabilities={artifacts:Boolean(store),dependencies:Boolean(cache)};
 return {runFiles,execute,plan,capabilities:execute.capabilities,readArtifact:store?store.read:undefined};
}
