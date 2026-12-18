import fs from 'node:fs/promises';
import path from 'node:path';
import {constants} from 'node:fs';
import os from 'node:os';

export const limits=Object.freeze({files:800,entries:4000,bytes:8*1024*1024,fileBytes:512*1024});
const blocked=/^(?:\.git|\.ssh|\.aws|\.gnupg|\.azure|\.kube|\.docker|\.npmrc|\.netrc|\.pypirc|\.env(?:\..*)?|\.started|node_modules|vendor|dist|build|coverage|\.next|\.cache|\.turbo|__pycache__|\.venv|venv)$/i;
const privateFile=/\.(?:pem|key|p12|pfx|kdbx)$/i;
const invalid=(x)=>!x||x==='.'||x==='..'||x.length>255||/[\\\x00-\x1f]/.test(x)||blocked.test(x)||privateFile.test(x);
export function safePath(relative){
 if(typeof relative!=='string'||relative.length>1024||relative.split('/').some(invalid))throw Error('Invalid or excluded snapshot path.');
 return relative.split('/');
}
function validateContents(content,max=limits.fileBytes){
 if(typeof content!=='string'||content.includes('\0'))throw Error('Snapshot supports UTF-8 text files only.');
 const bytes=Buffer.byteLength(content);if(bytes>max)throw Error('Snapshot file exceeds size limit.');return bytes;
}
export async function snapshot(root,{signal,exclude}={}){
 root=await fs.realpath(root);if(!(await fs.stat(root)).isDirectory())throw Error('Workspace must be a directory.');
 const files=Object.create(null),queue=[root];let entries=0,bytes=0,count=0,excluded=0;
 while(queue.length){
  signal?.throwIfAborted();const dir=queue.shift();
  for await(const e of await fs.opendir(dir)){
   signal?.throwIfAborted();if(++entries>limits.entries)throw Error('Snapshot entry limit exceeded; select a smaller workspace.');
   const abs=path.join(dir,e.name),relative=path.relative(root,abs).split(path.sep).join('/');
   if(invalid(e.name)||e.isSymbolicLink()||exclude?.has(relative)){excluded++;continue;}
   if(await fs.realpath(abs)!==abs){excluded++;continue;}
   const st=await fs.lstat(abs);
   if(st.isDirectory()){queue.push(abs);continue;}
   if(!st.isFile()||st.nlink!==1){excluded++;continue;}
   if(st.size>limits.fileBytes)throw Error('Snapshot file exceeds size limit: '+relative);
   const handle=await fs.open(abs,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
   try{
    const opened=await handle.stat();
    if(!opened.isFile()||opened.nlink!==1||opened.ino!==st.ino||opened.dev!==st.dev||await fs.realpath(abs)!==abs)throw Error('Workspace changed during snapshot.');
    const buf=Buffer.alloc(limits.fileBytes+1);let offset=0;
    while(offset<buf.length){const {bytesRead}=await handle.read(buf,offset,buf.length-offset,offset);if(!bytesRead)break;offset+=bytesRead;}
    if(offset>limits.fileBytes)throw Error('Snapshot file exceeds size limit: '+relative);
    let content;try{content=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(buf.subarray(0,offset));}catch{excluded++;continue;}
    if(content.includes('\0')){excluded++;continue;}
    if(++count>limits.files||(bytes+=offset)>limits.bytes)throw Error('Snapshot capacity exceeded; select a smaller workspace.');
    safePath(relative);files[relative]=content;
   }finally{await handle.close();}
  }
 }
 return {files,excluded,bytes,count};
}
export async function stage(files,{fileBytes=limits.fileBytes,bytes:maxBytes=limits.bytes}={}){
 if(!files||typeof files!=='object'||Array.isArray(files))throw Error('Invalid snapshot files.');
 const pairs=Object.entries(files);if(pairs.length>limits.files)throw Error('Snapshot file limit exceeded.');
 let bytes=0;for(const [relative,content] of pairs){safePath(relative);bytes+=validateContents(content,fileBytes);if(bytes>maxBytes)throw Error('Snapshot size limit exceeded.');}
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'started-run-'));const source=path.join(dir,'source');
 try{
  await fs.mkdir(source,{mode:0o755});await fs.chmod(source,0o755);
  for(const [relative,content] of pairs){
   const p=path.join(source,...safePath(relative));await fs.mkdir(path.dirname(p),{recursive:true,mode:0o755});for(let d=path.dirname(p);d!==source;d=path.dirname(d))await fs.chmod(d,0o755);await fs.writeFile(p,content,{flag:'wx',mode:0o644});await fs.chmod(p,0o644);
  }
  return {dir,source,cleanup:()=>fs.rm(dir,{recursive:true,force:true})};
 }catch(e){await fs.rm(dir,{recursive:true,force:true});throw e;}
}
