import {createServer} from 'node:http';
import {randomUUID,timingSafeEqual} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {gate} from './policy.js';
import {commandArgs,createDockerRunner,runnerVersion} from './docker.js';
import {validateArtifactPaths} from './artifacts.js';
import {limits,safePath} from './snapshot.js';

const MAX_BODY=16*1024*1024;
const reply=(res,status,value)=>{const data=JSON.stringify(value);res.writeHead(status,{'content-type':'application/json','content-length':Buffer.byteLength(data),'cache-control':'no-store'});res.end(data);};
async function readJson(req){
 let bytes=0;const chunks=[];
 if(Number(req.headers['content-length'])>MAX_BODY)throw Object.assign(Error('Request too large.'),{status:413});
 for await(const chunk of req){bytes+=chunk.length;if(bytes>MAX_BODY)throw Object.assign(Error('Request too large.'),{status:413});chunks.push(chunk);}
 try{return JSON.parse(Buffer.concat(chunks).toString());}catch{throw Object.assign(Error('Invalid JSON.'),{status:400});}
}
function equal(auth,expected){const a=Buffer.from(auth||''),b=Buffer.from(expected);return a.length===b.length&&timingSafeEqual(a,b);}
function request(body){
 if(!body||typeof body!=='object'||Array.isArray(body))throw Error('Invalid request.');
 const policy=gate(body);if(!policy.ok)throw Object.assign(Error(policy.error),{status:policy.status});
 if(body.confirm!==true)throw Object.assign(Error('Explicit confirmation required.'),{status:403});
 if(!body.command||typeof body.command!=='object')throw Error('Use explicit command {program,args}; legacy string commands cannot run.');
 const {program,args}=body.command;commandArgs(program,args);
 const files=body.files;if(!files||typeof files!=='object'||Array.isArray(files))throw Error('Invalid snapshot.');
 const pairs=Object.entries(files);let bytes=0;if(pairs.length>limits.files)throw Error('Snapshot file count exceeded.');
 for(const [p,value] of pairs){safePath(p);if(typeof value!=='string'||value.includes('\0')||Buffer.byteLength(value)>limits.fileBytes)throw Error('Invalid snapshot file.');bytes+=Buffer.byteLength(value);if(bytes>limits.bytes)throw Error('Snapshot size exceeded.');}
 const artifacts=body.artifacts===undefined?undefined:validateArtifactPaths(body.artifacts);
 // A dependency install is network access: the caller must confirm the exact cache key returned by POST /v1/plans.
 if(body.dependencies!==undefined&&(!body.dependencies||typeof body.dependencies!=='object'||typeof body.dependencies.key!=='string'||!['cached','network'].includes(body.dependencies.install)))throw Error('Invalid dependency approval.');
 return {program,args,files,artifacts,plan:body.dependencies};
}
export function createRunnerServer({secret,runner=createDockerRunner()}={}){
 if(typeof secret!=='string'||secret.length<24)throw Error('Configure RUNNER_SHARED_SECRET (at least 24 characters).');
 const sessions=new Map();let active=false;
 const server=createServer(async(req,res)=>{
  try{
   const url=new URL(req.url,'http://127.0.0.1');
   if(req.method==='GET'&&url.pathname==='/health')return reply(res,200,{ok:true,executionReady:'unverified'});
   if(!equal(req.headers.authorization,'Bearer '+secret))return reply(res,401,{error:'Unauthorized.'});
   if(req.method==='GET'&&url.pathname==='/fingerprint')return reply(res,200,{version:runnerVersion,backend:'docker-snapshot',network:false,dependencies:Boolean(runner.capabilities?.dependencies),artifacts:Boolean(runner.capabilities?.artifacts),executionReady:'unverified'});
   if(req.method==='POST'&&url.pathname==='/v1/plans'){
    let body;try{body=await readJson(req);if(!body?.files||typeof body.files!=='object'||Array.isArray(body.files))throw Error('Invalid snapshot.');}catch(e){return reply(res,e.status||400,{error:e.message});}
    try{return reply(res,200,{dependencies:runner.plan?await runner.plan({files:body.files}):null});}catch(e){return reply(res,400,{error:String(e.message).slice(0,500)});}
   }
   if(req.method==='POST'&&url.pathname==='/v1/sessions'){
    if(active)return reply(res,429,{error:'Runner busy.'});
    active=true;let input;
    try{input=request(await readJson(req));}catch(e){active=false;return reply(res,e.status||400,{error:e.message});}
    const id=randomUUID(),controller=new AbortController();const session={id,status:'running',createdAt:new Date().toISOString(),controller};
    if(sessions.size>=100)sessions.delete(sessions.keys().next().value);sessions.set(id,session);
    reply(res,202,{id,status:session.status});
    void (async()=>{try{const result=await runner.runFiles({...input,signal:controller.signal});session.result=result;session.status=result.code===0&&!result.timedOut?'ok':'failed';}
    catch(e){session.status=controller.signal.aborted?'cancelled':'failed';session.error=String(e.message).slice(0,1000);}
    finally{session.finishedAt=new Date().toISOString();active=false;}})();
    return;
   }
   const download=url.pathname.match(/^\/v1\/sessions\/([a-f0-9-]{36})\/artifacts\/(.+)$/);
   if(download&&req.method==='GET'){
    const session=sessions.get(download[1]),exported=session?.result?.artifacts;let relative;try{relative=decodeURIComponent(download[2]);}catch{return reply(res,400,{error:'Invalid path.'});}
    if(!exported?.id||!runner.readArtifact||!exported.files.some(f=>f.path===relative))return reply(res,404,{error:'Not found.'});
    try{const data=await runner.readArtifact(exported.id,relative);res.writeHead(200,{'content-type':'application/octet-stream','content-length':data.length,'cache-control':'no-store','x-content-type-options':'nosniff'});return res.end(data);}catch{return reply(res,404,{error:'Not found.'});}
   }
   const match=url.pathname.match(/^\/v1\/sessions\/([a-f0-9-]{36})$/);
   if(match){const session=sessions.get(match[1]);if(!session)return reply(res,404,{error:'Not found.'});
    if(req.method==='DELETE'){if(session.status==='running')session.controller.abort();return reply(res,202,{id:session.id,status:session.status});}
    if(req.method==='GET'){const {controller,...view}=session;const artifacts=view.result?.artifacts;return reply(res,200,{...view,...(artifacts?.directory?{result:{...view.result,artifacts:{id:artifacts.id,files:artifacts.files,bytes:artifacts.bytes,skipped:artifacts.skipped,missing:artifacts.missing}}}:{}),exitCode:view.result?.code??null});}
   }
   reply(res,404,{error:'Not found.'});
  }catch(e){if(!res.headersSent)reply(res,500,{error:'Runner request failed.'});}
 });
 server.requestTimeout=20000;server.headersTimeout=10000;return server;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const runner=createDockerRunner({image:process.env.RUNNER_IMAGE||undefined,...(process.env.RUNNER_DEPENDENCY_CACHE?{dependencies:{cacheDir:process.env.RUNNER_DEPENDENCY_CACHE,caFile:process.env.RUNNER_CA_FILE||undefined}}:{}),...(process.env.RUNNER_ARTIFACT_DIR?{artifactDir:process.env.RUNNER_ARTIFACT_DIR}:{})});
 const server=createRunnerServer({secret:process.env.RUNNER_SHARED_SECRET,runner});
 server.listen(Number(process.env.PORT||8787),'127.0.0.1',()=>console.log('[runner] local Docker execution service'));
}
