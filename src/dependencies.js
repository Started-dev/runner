import fs from 'node:fs/promises';
import path from 'node:path';
import {constants} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';

// Dependency-aware isolation: a separate, reviewed install phase that receives only the manifest and lockfile,
// runs with lifecycle scripts disabled, and produces a read-only cache that the offline command phase mounts.
export const DEPENDENCY_FORMAT=1;
export const dependencyLimits=Object.freeze({manifestBytes:1024*1024,lockBytes:16*1024*1024});
const sha=text=>createHash('sha256').update(text,'utf8').digest('hex');
const NPM_LOCKS=['package-lock.json','npm-shrinkwrap.json'];
const NPM_FIELDS=['name','version','dependencies','devDependencies','optionalDependencies','peerDependencies','overrides','bundleDependencies','bundledDependencies'];

async function boundedText(root,name,max){
 const file=path.join(root,name);let st;
 try{st=await fs.lstat(file);}catch(e){if(e.code==='ENOENT')return null;throw e;}
 if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1)throw Error('Dependency file must be a regular file: '+name);
 if(st.size>max)throw Error('Dependency file exceeds size limit: '+name);
 const handle=await fs.open(file,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
 try{
  const opened=await handle.stat();if(!opened.isFile()||opened.ino!==st.ino||opened.dev!==st.dev||opened.size>max)throw Error('Dependency file changed while reading: '+name);
  const buf=Buffer.alloc(max+1);let offset=0;
  while(offset<buf.length){const {bytesRead}=await handle.read(buf,offset,buf.length-offset,offset);if(!bytesRead)break;offset+=bytesRead;}
  if(offset>max)throw Error('Dependency file exceeds size limit: '+name);
  const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(buf.subarray(0,offset));
  if(text.includes('\0'))throw Error('Dependency file is not text: '+name);
  return text;
 }finally{await handle.close();}
}
export const directoryReader=root=>(name,max)=>boundedText(root,name,max);
export const filesReader=files=>async(name,max)=>{if(!Object.hasOwn(files,name))return null;const v=files[name];if(typeof v!=='string'||Buffer.byteLength(v)>max)throw Error('Dependency file exceeds size limit: '+name);return v;};

function npmPlan(manifestText,lockfile,lockText){
 let pkg,lock;
 try{pkg=JSON.parse(manifestText);}catch{throw Error('package.json is not valid JSON.');}
 try{lock=JSON.parse(lockText);}catch{throw Error(lockfile+' is not valid JSON.');}
 if(!pkg||typeof pkg!=='object'||Array.isArray(pkg))throw Error('package.json must be an object.');
 if(pkg.workspaces)return {unsupported:'npm workspaces are not supported by the dependency phase yet.'};
 if(!Number.isInteger(lock?.lockfileVersion)||lock.lockfileVersion<2||!lock.packages||typeof lock.packages!=='object'||!lock.packages[''])return {unsupported:lockfile+' must be lockfileVersion 2 or 3.'};
 for(const [key,entry] of Object.entries(lock.packages)){
  if(!key)continue;
  if(entry?.link)return {unsupported:'Linked local packages in '+lockfile+' are not supported.'};
  if(typeof entry?.resolved==='string'&&!/^https:\/\//.test(entry.resolved))return {unsupported:'Only https registry tarballs are supported; '+key+' resolves elsewhere.'};
  if(typeof entry?.resolved==='string'&&typeof entry.integrity!=='string')return {unsupported:key+' has no integrity hash in '+lockfile+'.'};
 }
 const fields=Object.fromEntries(NPM_FIELDS.filter(k=>Object.hasOwn(pkg,k)).map(k=>[k,pkg[k]]));
 return {ecosystem:'npm',manifest:'package.json',lockfile,lockHash:sha(lockText),inputHash:sha(JSON.stringify(fields)),files:{'package.json':manifestText,[lockfile]:lockText},packages:Object.keys(lock.packages).length-1};
}
// pip requirements must be fully pinned with hashes so the install is reproducible; no editable, URL, include or index options.
function pipPlan(text){
 const lines=text.replace(/\\\r?\n/g,' ').split(/\r?\n/).map(l=>l.replace(/(^|\s)#.*$/,'').trim()).filter(Boolean);
 if(!lines.length)return null;
 let count=0;
 for(const line of lines){
  if(line.startsWith('-'))return {unsupported:'requirements.txt options other than --hash are not supported: '+line.split(/\s/)[0]};
  const at=line.indexOf('--hash='),head=(at<0?line:line.slice(0,at)).trim(),requirement=head.split(';')[0].trim(),hashes=(at<0?'':line.slice(at)).split(/\s+/).filter(Boolean);
  if(!/^[A-Za-z0-9][A-Za-z0-9._-]*(\[[A-Za-z0-9,._-]+\])?==[A-Za-z0-9.!+_-]+$/.test(requirement))return {unsupported:'Every requirement must be pinned with ==: '+requirement.slice(0,120)};
  if(!hashes.length||hashes.some(h=>!/^--hash=sha256:[a-f0-9]{64}$/.test(h)))return {unsupported:'Every requirement needs --hash=sha256:… (pip --require-hashes): '+requirement.slice(0,120)};
  count++;
 }
 return {ecosystem:'pip',manifest:'requirements.txt',lockfile:'requirements.txt',lockHash:sha(text),inputHash:sha(text),files:{'requirements.txt':text},packages:count};
}
export async function detectDependencies(read){
 const manifest=await read('package.json',dependencyLimits.manifestBytes),requirements=await read('requirements.txt',dependencyLimits.manifestBytes);
 let lockfile=null,lockText=null;
 if(manifest!==null)for(const name of NPM_LOCKS){lockText=await read(name,dependencyLimits.lockBytes);if(lockText!==null){lockfile=name;break;}}
 let npm=null;
 if(manifest!==null){
  if(lockText!==null)npm=npmPlan(manifest,lockfile,lockText);
  else{let pkg;try{pkg=JSON.parse(manifest);}catch{pkg={};}if(['dependencies','devDependencies','optionalDependencies'].some(k=>pkg?.[k]&&Object.keys(pkg[k]).length))npm={unsupported:'npm dependencies require a committed package-lock.json.'};}
 }
 const pip=requirements!==null?pipPlan(requirements):null;
 if(npm?.ecosystem&&pip?.ecosystem)return {unsupported:'Projects with both npm and pip dependencies are not supported by one command yet.'};
 return npm?.ecosystem?npm:pip?.ecosystem?pip:npm||pip||null;
}
export function cacheKey(detected,image){return sha(JSON.stringify({format:DEPENDENCY_FORMAT,ecosystem:detected.ecosystem,image,lockHash:detected.lockHash,inputHash:detected.inputHash}));}
export function publicPlan(detected,image,install){
 if(!detected)return null;
 if(detected.unsupported)return {install:'unsupported',reason:detected.unsupported};
 return {ecosystem:detected.ecosystem,manifest:detected.manifest,lockfile:detected.lockfile,lockHash:detected.lockHash,key:cacheKey(detected,image),image,packages:detected.packages,install};
}

export function dependencyCache(dir){
 if(typeof dir!=='string'||!path.isAbsolute(dir))throw Error('Dependency cache directory must be an absolute path.');
 const location=key=>{if(!/^[a-f0-9]{64}$/.test(key))throw Error('Invalid dependency cache key.');return path.join(dir,key);};
 async function root(){await fs.mkdir(dir,{recursive:true,mode:0o700});const st=await fs.lstat(dir);if(!st.isDirectory()||st.isSymbolicLink())throw Error('Dependency cache must be a real directory.');return fs.realpath(dir);}
 async function has(key){
  try{const marker=path.join(location(key),'.started-complete.json'),st=await fs.lstat(marker);if(!st.isFile()||st.isSymbolicLink())return false;const m=JSON.parse(await fs.readFile(marker,'utf8'));return m.key===key&&m.format===DEPENDENCY_FORMAT;}catch{return false;}
 }
 async function begin(){const base=await root(),tmp=path.join(base,'.install-'+randomUUID());await fs.mkdir(tmp,{mode:0o700});return tmp;}
 async function seal(dirPath){
  const entries=[dirPath];
  while(entries.length){const p=entries.pop(),st=await fs.lstat(p);if(st.isSymbolicLink())continue;if(st.isDirectory()){for(const e of await fs.readdir(p))entries.push(path.join(p,e));await fs.chmod(p,0o555);}else await fs.chmod(p,st.mode&0o555);}
 }
 async function commit(tmp,key,meta){
  await fs.writeFile(path.join(tmp,'.started-complete.json'),JSON.stringify({format:DEPENDENCY_FORMAT,key,...meta,createdAt:new Date().toISOString()}),{flag:'wx',mode:0o444});
  await seal(tmp);
  try{await fs.rename(tmp,location(key));}catch(e){if(await has(key)){await discard(tmp);return location(key);}throw e;}
  return location(key);
 }
 async function discard(tmp){await chmodWritable(tmp).catch(()=>{});await fs.rm(tmp,{recursive:true,force:true});}
 async function chmodWritable(p){const st=await fs.lstat(p);if(st.isDirectory()&&!st.isSymbolicLink()){await fs.chmod(p,0o700);for(const e of await fs.readdir(p))await chmodWritable(path.join(p,e));}}
 return {dir,has,begin,commit,discard,location};
}

// Install script: copy only the manifest and lockfile, disable lifecycle scripts, then copy the result to the cache mount.
export function installScript(detected){
 if(detected.ecosystem==='npm')return 'set -eu\ncp /manifest/package.json /manifest/'+detected.lockfile+' /install/\ncd /install\nnpm ci --ignore-scripts --no-audit --no-fund --no-update-notifier --cache /tmp/npm-cache\nmkdir -p /install/node_modules\ncp -R /install/node_modules /out/node_modules\ncp /manifest/package.json /manifest/'+detected.lockfile+' /out/\n';
 if(detected.ecosystem==='pip')return 'set -eu\npython3 -m pip install --no-input --disable-pip-version-check --no-cache-dir --require-hashes --only-binary=:all: --target /install/python -r /manifest/requirements.txt\nmkdir -p /install/python\ncp -R /install/python /out/python\ncp /manifest/requirements.txt /out/\n';
 throw Error('Unsupported dependency ecosystem.');
}
