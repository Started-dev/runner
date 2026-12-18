import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';

// Authorized export: only the paths approved with the command, read back as a strict ustar stream
// produced inside the container, written to a fresh directory outside the workspace. Never follows links.
export const artifactLimits=Object.freeze({paths:16,files:512,bytes:32*1024*1024,fileBytes:16*1024*1024});
export const streamLimit=artifactLimits.bytes+artifactLimits.files*1536+1024*1024;
const protectedSegment=/^(?:\.git|\.ssh|\.aws|\.gnupg|\.npmrc|\.netrc|\.env(?:\..*)?|\.started)$/i;
const segmentInvalid=x=>!x||x==='.'||x==='..'||x.length>255||protectedSegment.test(x)||/\.(?:pem|key|p12|pfx)$/i.test(x);
export function validateArtifactPaths(paths){
 if(!Array.isArray(paths)||paths.length<1||paths.length>artifactLimits.paths)throw Error('Artifacts must list 1–16 relative paths.');
 const seen=[];
 for(const p of paths){
  if(typeof p!=='string'||!p||p.length>512||/[\\\x00-\x1f:*?"<>|]/.test(p)||p.startsWith('/')||p.split('/').some(segmentInvalid))throw Error('Invalid or protected artifact path.');
  const key=p.toLowerCase();if(seen.some(k=>k===key||key.startsWith(k+'/')||k.startsWith(key+'/')))throw Error('Artifact paths overlap.');seen.push(key);
 }
 return paths.slice();
}
const text=(buf,start,length)=>{const s=buf.subarray(start,start+length),end=s.indexOf(0);return s.subarray(0,end<0?s.length:end).toString('utf8');};
function octal(buf,start,length){
 const raw=text(buf,start,length).trim();
 if(buf[start]&0x80)throw Error('Unsupported tar size encoding.');
 if(!/^[0-7]*$/.test(raw))throw Error('Invalid tar header number.');
 return raw?parseInt(raw,8):0;
}
function checksum(header){let sum=0;for(let i=0;i<512;i++)sum+=i>=148&&i<156?32:header[i];return sum;}
// Returns regular files and directories; reports anything else as skipped. Throws on malformed or oversized streams.
export function parseTar(buf,allowed){
 const entries=[],skipped=[],keys=allowed.map(p=>p.replace(/\/+$/,''));let offset=0,files=0,bytes=0;
 const permitted=name=>keys.some(k=>name===k||name.startsWith(k+'/'));
 while(offset+512<=buf.length){
  const header=buf.subarray(offset,offset+512);
  if(header.every(b=>b===0))return {entries,skipped,complete:true};
  const magic=text(header,257,6);
  if(magic!=='ustar'&&magic!=='ustar ')throw Error('Artifact stream is not ustar.');
  if(octal(header,148,8)!==checksum(header))throw Error('Artifact stream checksum mismatch.');
  const prefix=text(header,345,155),base=text(header,0,100),type=String.fromCharCode(header[156]||48),size=octal(header,124,12);
  let name=(prefix?prefix+'/':'')+base;
  const directory=type==='5'||name.endsWith('/');name=name.replace(/\/+$/,'');
  const dataStart=offset+512,dataEnd=dataStart+size;offset=dataStart+Math.ceil(size/512)*512;
  if(dataEnd>buf.length)throw Error('Artifact stream ended early.');
  if(!name||name.startsWith('/')||name.split('/').some(segmentInvalid)||/[\\\x00-\x1f]/.test(name)||!permitted(name))throw Error('Artifact stream contains an unexpected path.');
  if(type==='0'&&!directory){
   if(++files>artifactLimits.files)throw Error('Artifact export exceeds 512 files.');
   if(size>artifactLimits.fileBytes)throw Error('Artifact file exceeds 16 MiB: '+name);
   if((bytes+=size)>artifactLimits.bytes)throw Error('Artifact export exceeds 32 MiB.');
   entries.push({path:name,type:'file',data:buf.subarray(dataStart,dataEnd)});
  }else if(type==='5'){entries.push({path:name,type:'dir'});}
  else skipped.push({path:name,type:type==='2'?'symlink':type==='1'?'hardlink':'special'});
 }
 return {entries,skipped,complete:false};
}
export async function outsideOf(dir,workspace){
 const real=await fs.realpath(dir);if(!workspace)return real;
 const root=await fs.realpath(workspace),rel=path.relative(root,real);
 if(rel===''||(!path.isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+path.sep)))throw Error('Artifact directory must be outside the workspace.');
 return real;
}
export function artifactStore(dir){
 if(typeof dir!=='string'||!path.isAbsolute(dir))throw Error('Artifact directory must be an absolute path.');
 async function write(stream,requested,{workspace,command}={}){
  const {entries,skipped,complete}=parseTar(stream,requested);
  if(!complete)throw Error('Artifact stream was incomplete.');
  await fs.mkdir(dir,{recursive:true,mode:0o700});const base=await outsideOf(dir,workspace),id=randomUUID(),target=path.join(base,id),filesDir=path.join(target,'files');
  await fs.mkdir(filesDir,{recursive:true,mode:0o700});
  try{
   const files=[];let bytes=0;
   for(const e of entries){
    const destination=path.join(filesDir,...e.path.split('/'));
    if(e.type==='dir'){await fs.mkdir(destination,{recursive:true,mode:0o700});continue;}
    await fs.mkdir(path.dirname(destination),{recursive:true,mode:0o700});
    await fs.writeFile(destination,e.data,{flag:'wx',mode:0o600});
    files.push({path:e.path,bytes:e.data.length,sha256:createHash('sha256').update(e.data).digest('hex')});bytes+=e.data.length;
   }
   const missing=requested.filter(p=>!entries.some(e=>e.path===p.replace(/\/+$/,'')||e.path.startsWith(p.replace(/\/+$/,'')+'/')));
   const manifest={format:1,id,createdAt:new Date().toISOString(),requested,files,bytes,skipped,missing,...(command?{command}:{})};
   await fs.writeFile(path.join(target,'manifest.json'),JSON.stringify(manifest,null,2),{flag:'wx',mode:0o600});
   return {id,directory:filesDir,files,bytes,skipped,missing};
  }catch(e){await fs.rm(target,{recursive:true,force:true});throw e;}
 }
 async function read(id,relative){
  if(!/^[a-f0-9-]{36}$/.test(id)||typeof relative!=='string')throw Error('Not found.');
  const manifest=JSON.parse(await fs.readFile(path.join(dir,id,'manifest.json'),'utf8')),entry=manifest.files.find(f=>f.path===relative);
  if(!entry)throw Error('Not found.');
  const data=await fs.readFile(path.join(dir,id,'files',...entry.path.split('/')));
  if(createHash('sha256').update(data).digest('hex')!==entry.sha256)throw Error('Artifact changed since export.');
  return data;
 }
 return {dir,write,read};
}
