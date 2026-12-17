import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {snapshot,stage} from './snapshot.js';
const DEFAULT_IMAGE='node:22-bookworm-slim';
const socket='unix:///var/run/docker.sock';
const maxOutput=24000;
export function commandArgs(program,args){
 if(typeof program!=='string'||!/^\w[\w.-]{0,127}$/.test(program)||!Array.isArray(args)||args.length>100||args.some(x=>typeof x!=='string'||x.length>8192||x.includes('\0')))throw Error('Invalid command.');
 return [program,...args];
}
function imageName(image){if(typeof image!=='string'||!/^([a-zA-Z0-9][a-zA-Z0-9._:/-]*)(?:@sha256:[a-f0-9]{64})?$/.test(image)||image.length>256)throw Error('Invalid trusted image reference.');return image;}
export function containerArgs({name,source,image,program,args}){
 if(source.includes(',')||source.includes('\n'))throw Error('Unsupported staging path.');
 return ['create','--name',name,'--label','dev.started.runner=preview','--pull','never','--network','none','--read-only','--user','65532:65532','--cap-drop','ALL','--security-opt','no-new-privileges:true','--pids-limit','64','--memory','512m','--memory-swap','512m','--cpus','1','--init','--no-healthcheck','--log-driver','none',
 '--mount','type=bind,source='+source+',target=/snapshot,readonly','--tmpfs','/work:rw,nosuid,nodev,size=128m,mode=1777','--tmpfs','/tmp:rw,nosuid,nodev,size=64m,mode=1777','--env','HOME=/tmp','--env','TMPDIR=/tmp','--workdir','/work',
 '--entrypoint','/bin/sh',imageName(image),'-c','cp -R /snapshot/. /work/ && exec "$@"','started',...commandArgs(program,args)];
}
function dockerCall(args,{timeoutMs=10000,signal}={}){
 return new Promise((resolve,reject)=>{
  signal?.throwIfAborted();const child=spawn('docker',['--host',socket,...args],{shell:false,stdio:['ignore','pipe','pipe'],windowsHide:true,cwd:'/',env:{PATH:process.env.PATH||'/usr/bin:/bin',HOME:process.env.HOME||'/tmp',LANG:'C'}});
  let output='',timedOut=false,aborted=false;
  const append=b=>{output=(output+b.toString()).slice(-maxOutput);};
  const kill=()=>{aborted=true;child.kill('SIGKILL');};
  const timer=setTimeout(()=>{timedOut=true;child.kill('SIGKILL');},timeoutMs);
  signal?.addEventListener('abort',kill,{once:true});if(signal?.aborted)kill();
  const cleanup=()=>{clearTimeout(timer);signal?.removeEventListener('abort',kill);};
  child.stdout.on('data',append);child.stderr.on('data',append);
  child.on('error',e=>{cleanup();reject(Error('Docker executor unavailable: '+e.message));});
  child.on('close',(code,signal)=>{cleanup();resolve({code,signal,timedOut,aborted,output});});
 });
}
function success(result,operation){if(result.code!==0||result.timedOut||result.aborted)throw Error('Docker '+operation+' failed: '+result.output.slice(-1000));}
export function createDockerRunner({image=DEFAULT_IMAGE,invoke=dockerCall,timeoutMs=30000}={}){
 imageName(image);if(!Number.isInteger(timeoutMs)||timeoutMs<100||timeoutMs>120000)throw Error('Invalid command timeout.');
 let active=false;
 async function runFiles({files,program,args,signal}){
  if(active)throw Error('Runner busy; retry after current command.');active=true;
  let staged,name,created=false,attempted=false;
  try{
   commandArgs(program,args);signal?.throwIfAborted();staged=await stage(files);signal?.throwIfAborted();
   name='started-'+randomUUID();attempted=true;
   const setup=await invoke(containerArgs({name,source:staged.source,image,program,args}),{signal,timeoutMs:15000});success(setup,'create');created=true;
   const execution=await invoke(['start','--attach',name],{signal,timeoutMs});
   if(execution.aborted||signal?.aborted)throw Error('Sandbox command cancelled.');
   if(execution.timedOut)return {code:null,signal:'SIGKILL',timedOut:true,output:execution.output,backend:'docker-snapshot'};
   const inspected=await invoke(['inspect','--format','{{json .State}}',name],{signal,timeoutMs:5000});success(inspected,'inspect');
   let state;try{state=JSON.parse(inspected.output);}catch{throw Error('Docker returned invalid execution evidence.');}
   if(state.Status!=='exited'||state.Running!==false||!Number.isInteger(state.ExitCode)||state.ExitCode<0||state.Error||execution.code!==state.ExitCode)throw Error('Docker command did not produce confirmed exit evidence.');
   return {code:state.ExitCode,signal:null,timedOut:false,output:execution.output,backend:'docker-snapshot'};
  }finally{
   try{
    if(attempted){
     const cleanup=await invoke(['rm','--force','--volumes',name],{timeoutMs:10000});
     if(cleanup.code!==0&&(created||!cleanup.output.includes('No such container')))throw Error('Container cleanup failed; inspect '+name+' before continuing.');
    }
   }finally{try{await staged?.cleanup();}finally{active=false;}}
  }
 }
 async function execute({program,args,cwd,signal}){commandArgs(program,args);const snap=await snapshot(cwd,{signal});const r=await runFiles({files:snap.files,program,args,signal});return {...r,snapshot:{files:snap.count,excluded:snap.excluded,bytes:snap.bytes}};}
 return {runFiles,execute};
}
