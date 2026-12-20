import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createDockerRunner,containerArgs,installArgs} from './docker.js';
import {detectDependencies,filesReader,cacheKey} from './dependencies.js';
import {parseTar,validateArtifactPaths,artifactStore} from './artifacts.js';
import {createRunnerServer} from './server.js';
async function unseal(p){try{const st=await fs.lstat(p);if(st.isDirectory()&&!st.isSymbolicLink()){await fs.chmod(p,0o700);for(const e of await fs.readdir(p))await unseal(path.join(p,e));}}catch{}}
const temp=async t=>{const p=await fs.mkdtemp(path.join(os.tmpdir(),'runner-build-'));t.after(async()=>{await unseal(p);await fs.rm(p,{recursive:true,force:true});});return p;};
const ok=(output='')=>({code:0,signal:null,output,timedOut:false,aborted:false});
const lock=JSON.stringify({lockfileVersion:3,packages:{'':{dependencies:{a:'1.0.0'}},'node_modules/a':{version:'1.0.0',resolved:'https://registry.npmjs.org/a/-/a-1.0.0.tgz',integrity:'sha512-x'}}});
const pkg=JSON.stringify({name:'x',dependencies:{a:'1.0.0'}});
const hash='--hash=sha256:'+'a'.repeat(64);

function tar(entries){
 const blocks=[];
 for(const {name,type='0',data=Buffer.alloc(0),link=''} of entries){
  const h=Buffer.alloc(512);h.write(name,0,100);h.write('0000644\0',100);h.write('0000000\0',108);h.write('0000000\0',116);h.write(data.length.toString(8).padStart(11,'0')+'\0',124);h.write('00000000000\0',136);h.write('        ',148);h.write(type,156);h.write(link,157);h.write('ustar\0',257);h.write('00',263);
  let sum=0;for(const b of h)sum+=b;h.write(sum.toString(8).padStart(6,'0')+'\0 ',148);blocks.push(h,data,Buffer.alloc((512-data.length%512)%512));
 }
 return Buffer.concat([...blocks,Buffer.alloc(1024)]);
}

test('dependency detection requires reproducible lockfiles and rejects unsupported layouts',async()=>{
 const npm=await detectDependencies(filesReader({'package.json':pkg,'package-lock.json':lock}));assert.equal(npm.ecosystem,'npm');assert.equal(npm.packages,1);assert.match(npm.lockHash,/^[a-f0-9]{64}$/);
 assert.equal(await detectDependencies(filesReader({'package.json':JSON.stringify({name:'none'})})),null);
 assert.match((await detectDependencies(filesReader({'package.json':pkg}))).unsupported,/package-lock/);
 assert.match((await detectDependencies(filesReader({'package.json':JSON.stringify({workspaces:['a']}),'package-lock.json':lock}))).unsupported,/workspaces/);
 assert.match((await detectDependencies(filesReader({'package.json':pkg,'package-lock.json':JSON.stringify({lockfileVersion:1,dependencies:{}})}))).unsupported,/lockfileVersion/);
 assert.match((await detectDependencies(filesReader({'package.json':pkg,'package-lock.json':JSON.stringify({lockfileVersion:3,packages:{'':{},'node_modules/a':{resolved:'git+ssh://x',integrity:'y'}}})}))).unsupported,/https/);
 assert.match((await detectDependencies(filesReader({'package.json':pkg,'package-lock.json':JSON.stringify({lockfileVersion:3,packages:{'':{},'node_modules/a':{link:true}}})}))).unsupported,/Linked/);
 const pip=await detectDependencies(filesReader({'requirements.txt':'# pinned\nrequests==2.32.3 \\\n    '+hash+'\nidna==3.7 ; python_version >= "3.8" '+hash+'\n'}));assert.equal(pip.ecosystem,'pip');assert.equal(pip.packages,2);
 for(const text of ['requests>=2','requests==2.0','-e .\n','--index-url https://x\nrequests==2.0 '+hash,'https://evil/x.whl '+hash,'requests==2.0 --hash=md5:abc'])assert.ok((await detectDependencies(filesReader({'requirements.txt':text}))).unsupported,text);
 assert.match((await detectDependencies(filesReader({'package.json':pkg,'package-lock.json':lock,'requirements.txt':'a==1 '+hash}))).unsupported,/both npm and pip/);
 assert.notEqual(cacheKey(npm,'node:22'),cacheKey(npm,'node:20'));
});
test('install phase sees only the manifest and lockfile, disables lifecycle scripts, and command phase stays offline',()=>{
 const detected={ecosystem:'npm',lockfile:'package-lock.json'};
 const flags=installArgs({name:'i',manifest:'/tmp/m',output:'/tmp/o',image:'node:22-bookworm-slim',detected,user:'65532:65532',caFile:'/etc/ca.pem'});
 assert.equal(flags[flags.indexOf('--network')+1],'bridge');for(const f of ['--read-only','--cap-drop','--security-opt','--pids-limit','--memory'])assert.ok(flags.includes(f),f);
 const mounts=flags.filter((_,i)=>flags[i-1]==='--mount');assert.deepEqual(mounts.map(m=>m.split(',')[2]),['target=/manifest','target=/out','target=/etc/started/ca.pem']);assert.ok(!mounts.some(m=>m.includes('/snapshot')));
 assert.match(flags.at(-1),/npm ci --ignore-scripts/);assert.throws(()=>installArgs({name:'i',manifest:'/tmp/m',output:'/tmp/o',image:'node:22',detected,user:'1:1',registry:'http://insecure'}),/https/);
 const pip=installArgs({name:'i',manifest:'/tmp/m',output:'/tmp/o',image:'python:3.12-slim',detected:{ecosystem:'pip',lockfile:'requirements.txt'},user:'1:1'});assert.match(pip.at(-1),/--require-hashes --only-binary=:all:/);
 const run=containerArgs({name:'r',source:'/tmp/s',image:'node:22-bookworm-slim',program:'npm',args:['test'],dependencies:{ecosystem:'npm',path:'/cache/k',lockfile:'package-lock.json',linkLockfile:true},exportPaths:['dist']});
 assert.equal(run[run.indexOf('--network')+1],'none');assert.ok(run.includes('type=bind,source=/cache/k,target=/deps,readonly'));assert.ok(run.includes('STARTED_EXPORT=dist'));assert.deepEqual(run.slice(-2),['npm','test']);assert.match(run[run.indexOf('-c')+1],/ln -s \/deps\/node_modules/);
 assert.throws(()=>containerArgs({name:'r',source:'/tmp/s',image:'node:22',program:'node',args:[],exportPaths:['../x']}),/artifact path/);
 assert.throws(()=>containerArgs({name:'r',source:'/tmp/s',image:'node:22',program:'node',args:[],dependencies:{ecosystem:'npm',path:'/a,b',lockfile:'x'}}),/mount path/);
});
test('artifact stream parser accepts only approved regular files and directories within limits',()=>{
 const good=tar([{name:'dist/',type:'5'},{name:'dist/a.js',data:Buffer.from('a')},{name:'dist/l',type:'2',link:'/etc/passwd'}]);
 const r=parseTar(good,['dist']);assert.equal(r.complete,true);assert.deepEqual(r.entries.map(e=>e.path),['dist','dist/a.js']);assert.deepEqual(r.skipped,[{path:'dist/l',type:'symlink'}]);
 for(const name of ['../x','/abs','other/a.js','dist/../x','dist/.env','dist/.git/config'])assert.throws(()=>parseTar(tar([{name,data:Buffer.from('x')}]),['dist']),/unexpected path/,name);
 const corrupt=Buffer.from(good);corrupt[0]^=1;assert.throws(()=>parseTar(corrupt,['dist']),/checksum/);
 assert.throws(()=>parseTar(good.subarray(0,1024),['dist']),/ended early/);assert.equal(parseTar(good.subarray(0,512),['dist']).complete,false);
 assert.throws(()=>parseTar(Buffer.alloc(512,1),['dist']),/ustar/);
 assert.throws(()=>parseTar(tar(Array.from({length:513},(_,i)=>({name:'dist/f'+i}))),['dist']),/512 files/);
 assert.throws(()=>validateArtifactPaths(['dist','dist/a']),/overlap/);assert.throws(()=>validateArtifactPaths([]),/1–16/);
});
test('dependency approval is enforced: no unreviewed network install, changed manifests refused, misconfiguration fails closed',async t=>{
 const root=await temp(t),cacheDir=path.join(await temp(t),'cache');await fs.writeFile(path.join(root,'package.json'),pkg);await fs.writeFile(path.join(root,'package-lock.json'),lock);
 const calls=[];const runner=createDockerRunner({dependencies:{cacheDir},invoke:async args=>{calls.push(args);if(args[0]==='inspect')return ok(JSON.stringify({Status:'exited',Running:false,ExitCode:0}));return ok();}});
 const plan=await runner.plan({cwd:root});assert.equal(plan.install,'network');
 await assert.rejects(runner.execute({cwd:root,program:'npm',args:['test']}),/approved plan/);assert.equal(calls.length,0);
 await assert.rejects(runner.execute({cwd:root,program:'npm',args:['test'],plan:{...plan,key:'f'.repeat(64)}}),/changed since review/);
 await assert.rejects(runner.execute({cwd:root,program:'npm',args:['test'],plan:{...plan,install:'cached'}}),/cache missing/);assert.equal(calls.length,0);
 const r=await runner.execute({cwd:root,program:'npm',args:['test'],plan});assert.equal(r.dependencies.cache,'installed');assert.deepEqual(calls.map(c=>c[0]),['create','start','inspect','rm','create','start','inspect','rm']);
 assert.equal(calls[0][calls[0].indexOf('--network')+1],'bridge');assert.equal(calls[4][calls[4].indexOf('--network')+1],'none');
 assert.equal((await runner.plan({cwd:root})).install,'cached');
 const failing=createDockerRunner({dependencies:{cacheDir:path.join(cacheDir,'other')},invoke:async args=>args[0]==='inspect'?ok(JSON.stringify({Status:'exited',Running:false,ExitCode:1})):args[0]==='start'?{...ok('npm ERR'),code:1}:ok()});
 await assert.rejects(failing.execute({cwd:root,program:'npm',args:['test'],plan:await failing.plan({cwd:root})}),/installation failed/);assert.deepEqual((await fs.readdir(path.join(cacheDir,'other'))),[]);
 await assert.rejects(createDockerRunner({invoke:async()=>ok()}).execute({cwd:root,program:'npm',args:['test'],plan}),/not configured/);
 assert.equal(await createDockerRunner().plan({cwd:root}),null);
});
test('HTTP API plans dependencies, requires explicit approval key, and serves only exported manifest entries',async t=>{
 const secret='test-secret-abcdefghijklmnopqrstuvwxyz';let input;
 const runner={capabilities:{dependencies:true,artifacts:true},plan:async({files})=>({ecosystem:'npm',key:'k'.repeat(64),install:'network',files:Object.keys(files).length}),
  runFiles:async x=>{input=x;return {code:0,signal:null,timedOut:false,output:'',backend:'docker-snapshot',artifacts:{id:'00000000-0000-0000-0000-000000000000',directory:'/private/host/path',files:[{path:'dist/a.js',bytes:1,sha256:'x'}],bytes:1}};},
  readArtifact:async(id,p)=>{assert.equal(p,'dist/a.js');return Buffer.from('A');}};
 const s=createRunnerServer({secret,runner});await new Promise(r=>s.listen(0,'127.0.0.1',r));t.after(()=>s.close());const url='http://127.0.0.1:'+s.address().port,auth={authorization:'Bearer '+secret,'content-type':'application/json'};
 const planned=await (await fetch(url+'/v1/plans',{method:'POST',headers:auth,body:JSON.stringify({files:{'package.json':'{}'}})})).json();assert.equal(planned.dependencies.install,'network');
 const body={kit:{tools:{deny:['wallet.sign']}},command:{program:'npm',args:['test']},confirm:true,files:{a:'x'},artifacts:['dist'],dependencies:planned.dependencies};
 assert.equal((await fetch(url+'/v1/sessions',{method:'POST',headers:auth,body:JSON.stringify({...body,artifacts:['../x']})})).status,400);
 assert.equal((await fetch(url+'/v1/sessions',{method:'POST',headers:auth,body:JSON.stringify({...body,dependencies:{install:'network'}})})).status,400);
 const {id}=await (await fetch(url+'/v1/sessions',{method:'POST',headers:auth,body:JSON.stringify(body)})).json();await new Promise(r=>setTimeout(r,20));
 assert.deepEqual(input.artifacts,['dist']);assert.equal(input.plan.key,'k'.repeat(64));
 const view=await (await fetch(url+'/v1/sessions/'+id,{headers:auth})).json();assert.equal(view.result.artifacts.directory,undefined);assert.equal(view.result.artifacts.files[0].path,'dist/a.js');
 const file=await fetch(url+'/v1/sessions/'+id+'/artifacts/dist%2Fa.js',{headers:auth});assert.equal(file.status,200);assert.equal(await file.text(),'A');
 assert.equal((await fetch(url+'/v1/sessions/'+id+'/artifacts/..%2F..%2Fetc%2Fpasswd',{headers:auth})).status,404);assert.equal((await fetch(url+'/v1/sessions/'+id+'/artifacts/dist%2Fa.js')).status,401);
 const fp=await (await fetch(url+'/fingerprint',{headers:auth})).json();assert.equal(fp.version,'0.5.0');assert.equal(fp.artifacts,true);
});

test('large lockfile uses dependency limits and a null approval cannot silently mount a new cache',async t=>{
 const root=await temp(t),cacheDir=path.join(await temp(t),'cache');await fs.writeFile(path.join(root,'package.json'),pkg);await fs.writeFile(path.join(root,'package-lock.json'),lock+' '.repeat(600*1024));
 const calls=[];const runner=createDockerRunner({dependencies:{cacheDir},invoke:async args=>{calls.push(args);if(args[0]==='inspect')return ok(JSON.stringify({Status:'exited',Running:false,ExitCode:0}));return ok();}});
 const approved=await runner.plan({cwd:root});assert.equal(approved.install,'network');
 await assert.rejects(runner.execute({cwd:root,program:'npm',args:['test'],plan:null}),/changed since review/);assert.equal(calls.length,0);
 const result=await runner.execute({cwd:root,program:'npm',args:['test'],plan:approved});assert.equal(result.dependencies.cache,'installed');
 await assert.rejects(runner.execute({cwd:root,program:'npm',args:['test'],plan:null}),/changed since review/);
 assert.equal((await runner.plan({cwd:root})).install,'cached');
});
test('stores cannot create directories in a workspace, and cache aliases do not count as hits',async t=>{
 const root=await temp(t);await fs.writeFile(path.join(root,'package.json'),pkg);await fs.writeFile(path.join(root,'package-lock.json'),lock);
 const inside=path.join(root,'new','cache'),runner=createDockerRunner({dependencies:{cacheDir:inside}});
 await assert.rejects(runner.plan({cwd:root}),/outside the workspace/);await assert.rejects(fs.access(path.join(root,'new')));
 const store=artifactStore(path.join(root,'new','artifacts'));
 await assert.rejects(store.write(tar([{name:'report',data:Buffer.from('a')}]),['report'],{workspace:root}),/outside the workspace/);await assert.rejects(fs.access(path.join(root,'new')));
});
test('strict tar EOF and portable paths; exported files cannot be read through symlinks or forged manifests',async t=>{
 const stream=tar([{name:'dist/a',data:Buffer.from('a')}]);
 assert.equal(parseTar(stream.subarray(0,-512),['dist']).complete,false);
 assert.throws(()=>parseTar(Buffer.concat([stream,Buffer.from('unexpected')]),['dist']),/trailer/);
 for(const name of ['dist/.kube/config','dist/.pypirc','dist/CON.txt','dist/file:stream','dist/file.'])assert.throws(()=>parseTar(tar([{name}]),['dist']),/unexpected path/);
 assert.throws(()=>parseTar(tar([{name:'dist/A/x'},{name:'dist/a/y'}]),['dist']),/overlapping/);
 assert.throws(()=>parseTar(tar([{name:'dist/a'},{name:'dist/a/b'}]),['dist']),/overlapping/);
 const base=await temp(t),store=artifactStore(path.join(base,'exports')),result=await store.write(stream,['dist']);
 assert.equal((await store.read(result.id,'dist/a')).toString(),'a');
 const exported=path.join(result.directory,'dist','a'),outside=path.join(base,'outside');await fs.writeFile(outside,'a');await fs.unlink(exported);await fs.symlink(outside,exported);
 await assert.rejects(store.read(result.id,'dist/a'),/regular store entry/);
 const manifestPath=path.join(path.dirname(result.directory),'manifest.json'),manifest=JSON.parse(await fs.readFile(manifestPath,'utf8'));manifest.files[0].path='../../outside';await fs.writeFile(manifestPath,JSON.stringify(manifest));
 await assert.rejects(store.read(result.id,'../../outside'),/Not found/);
});
