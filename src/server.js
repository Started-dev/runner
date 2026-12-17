import {createServer} from 'node:http';
import {randomUUID,timingSafeEqual} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {gate} from './policy.js';
import {commandArgs,createDockerRunner} from './docker.js';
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
 return {program,args,files};
}
export function createRunnerServer({secret,runner=createDockerRunner()}={}){
 if(typeof secret!=='string'||secret.length<24)throw Error('Configure RUNNER_SHARED_SECRET (at least 24 characters).');
 const sessions=new Map();let active=false;
 const server=createServer(async(req,res)=>{
  try{
   const url=new URL(req.url,'http://127.0.0.1');
   if(req.method==='GET'&&url.pathname==='/health')return reply(res,200,{ok:true,executionReady:'unverified'});
   if(!equal(req.headers.authorization,'Bearer '+secret))return reply(res,401,{error:'Unauthorized.'});
   if(req.method==='GET'&&url.pathname==='/fingerprint')return reply(res,200,{version:'0.3.0',backend:'docker-snapshot',network:false,executionReady:'unverified'});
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
   const match=url.pathname.match(/^\/v1\/sessions\/([a-f0-9-]{36})$/);
   if(match){const session=sessions.get(match[1]);if(!session)return reply(res,404,{error:'Not found.'});
    if(req.method==='DELETE'){if(session.status==='running')session.controller.abort();return reply(res,202,{id:session.id,status:session.status});}
    if(req.method==='GET'){const {controller,...view}=session;return reply(res,200,{...view,exitCode:view.result?.code??null});}
   }
   reply(res,404,{error:'Not found.'});
  }catch(e){if(!res.headersSent)reply(res,500,{error:'Runner request failed.'});}
 });
 server.requestTimeout=20000;server.headersTimeout=10000;return server;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const runner=createDockerRunner({image:process.env.RUNNER_IMAGE||undefined});
 const server=createRunnerServer({secret:process.env.RUNNER_SHARED_SECRET,runner});
 server.listen(Number(process.env.PORT||8787),'127.0.0.1',()=>console.log('[runner] local Docker execution service'));
}
