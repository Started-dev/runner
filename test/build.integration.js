import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {createDockerRunner} from '../src/index.js';

// Real Docker + registry access. Set RUNNER_TEST_CA_FILE when a TLS-inspecting proxy sits between Docker and the registry.
const caFile=process.env.RUNNER_TEST_CA_FILE||undefined;
const temp=async(t,prefix)=>{const p=await fs.mkdtemp(path.join(os.tmpdir(),prefix));t.after(async()=>{await fs.chmod(p,0o700).catch(()=>{});await unseal(p);await fs.rm(p,{recursive:true,force:true});});return p;};
async function unseal(p){try{const st=await fs.lstat(p);if(st.isDirectory()&&!st.isSymbolicLink()){await fs.chmod(p,0o700);for(const e of await fs.readdir(p))await unseal(path.join(p,e));}}catch{}}
const lock={name:'fixture',version:'1.0.0',lockfileVersion:3,requires:true,packages:{'':{name:'fixture',version:'1.0.0',dependencies:{'is-number':'7.0.0'}},'node_modules/is-number':{version:'7.0.0',resolved:'https://registry.npmjs.org/is-number/-/is-number-7.0.0.tgz',integrity:'sha512-41Cifkg6e8TylSpdtTpeLVMqvSBEVzTttHvERD741+pnZ8ANv0004MRL43QKPDlK9cGvNp6NZWZUBlbGXYxxng==',license:'MIT',engines:{node:'>=0.12.0'}}}};
const pkg={name:'fixture',version:'1.0.0',scripts:{preinstall:'node -e "require(\'fs\').writeFileSync(\'/out/lifecycle-ran\',\'x\')"',test:'node test.js'},dependencies:{'is-number':'7.0.0'}};

test('real Docker: reviewed lockfile install, offline command with read-only dependency cache, cache reuse and change detection',{timeout:240000},async t=>{
 const root=await temp(t,'started-deps-'),cacheDir=path.join(await temp(t,'started-cache-'),'deps');
 await fs.writeFile(path.join(root,'package.json'),JSON.stringify(pkg,null,2));await fs.writeFile(path.join(root,'package-lock.json'),JSON.stringify(lock,null,2));
 await fs.writeFile(path.join(root,'test.js'),`const isNumber=require('is-number'),os=require('node:os'),fs=require('node:fs'),assert=require('node:assert/strict');assert.equal(isNumber(5),true);assert.deepEqual(Object.keys(os.networkInterfaces()),['lo']);assert.throws(()=>fs.writeFileSync('node_modules/is-number/x','no'));assert.equal(fs.existsSync('/deps/lifecycle-ran'),false);console.log('dependency checks passed');`);
 const runner=createDockerRunner({timeoutMs:20000,dependencies:{cacheDir,caFile,installTimeoutMs:180000}});
 const plan=await runner.plan({cwd:root});assert.equal(plan.ecosystem,'npm');assert.equal(plan.install,'network');assert.equal(plan.lockfile,'package-lock.json');assert.equal(plan.packages,1);
 await assert.rejects(runner.execute({cwd:root,program:'node',args:['test.js']}),/requires an approved plan/);
 const first=await runner.execute({cwd:root,program:'npm',args:['test'],plan});assert.equal(first.code,0,first.output);assert.match(first.output,/dependency checks passed/);assert.equal(first.dependencies.cache,'installed');
 await assert.rejects(fs.access(path.join(root,'node_modules')));
 const again=await runner.plan({cwd:root});assert.equal(again.install,'cached');assert.equal(again.key,plan.key);
 const second=await runner.execute({cwd:root,program:'node',args:['test.js'],plan:again});assert.equal(second.code,0,second.output);assert.equal(second.dependencies.cache,'hit');
 const cached=path.join(cacheDir,plan.key);for(const p of [cached,path.join(cached,'node_modules'),path.join(cached,'node_modules','is-number','index.js')])assert.equal((await fs.stat(p)).mode&0o222,0,'cache entry is sealed read-only: '+p);await assert.rejects(fs.access(path.join(cached,'lifecycle-ran')));
 await fs.writeFile(path.join(root,'package-lock.json'),JSON.stringify({...lock,packages:{...lock.packages,'':{...lock.packages[''],version:'1.0.1'}}},null,2));
 await assert.rejects(runner.execute({cwd:root,program:'node',args:['test.js'],plan:again}),/changed since review/);
});

test('real Docker: approved artifacts are exported outside the workspace with hashes; links skipped; host unchanged',{timeout:60000},async t=>{
 const root=await temp(t,'started-art-'),artifactDir=path.join(await temp(t,'started-art-out-'),'artifacts');
 await fs.writeFile(path.join(root,'build.js'),`const fs=require('node:fs');fs.mkdirSync('dist/sub',{recursive:true});fs.writeFileSync('dist/app.js','console.log(1)');fs.writeFileSync('dist/sub/data.json','{"ok":true}');fs.symlinkSync('/etc/passwd','dist/link');fs.writeFileSync('report.txt','r');console.log('stdout stays in output');process.exit(Number(process.argv[2]||0));`);
 const runner=createDockerRunner({timeoutMs:20000,artifactDir});assert.equal(runner.execute.capabilities.artifacts,true);
 const r=await runner.execute({cwd:root,program:'node',args:['build.js','3'],artifacts:['dist','report.txt','missing.txt']});
 assert.equal(r.code,3);assert.match(r.output,/stdout stays in output/);assert.ok(!r.artifacts.error,r.artifacts.error);
 assert.deepEqual(r.artifacts.files.map(f=>f.path).sort(),['dist/app.js','dist/sub/data.json','report.txt']);assert.deepEqual(r.artifacts.missing,['missing.txt']);assert.deepEqual(r.artifacts.skipped.map(s=>s.type),['symlink']);
 const exported=await fs.readFile(path.join(r.artifacts.directory,'dist','app.js'));assert.equal(createHash('sha256').update(exported).digest('hex'),r.artifacts.files.find(f=>f.path==='dist/app.js').sha256);
 const manifest=JSON.parse(await fs.readFile(path.join(path.dirname(r.artifacts.directory),'manifest.json'),'utf8'));assert.equal(manifest.command.exitCode,3);
 await assert.rejects(fs.access(path.join(root,'dist')));await assert.rejects(fs.lstat(path.join(r.artifacts.directory,'dist','link')));
 const inside=createDockerRunner({artifactDir:path.join(root,'exports')});await fs.mkdir(path.join(root,'exports'));const bad=await inside.execute({cwd:root,program:'node',args:['build.js'],artifacts:['dist']});assert.match(bad.artifacts.error,/outside the workspace/);
 await assert.rejects(createDockerRunner().execute({cwd:root,program:'node',args:['build.js'],artifacts:['dist']}),/not configured/);
});

import {spawnSync} from 'node:child_process';
const pythonImage=process.env.RUNNER_TEST_PYTHON_IMAGE||'python:3.12-slim';
const hasPython=spawnSync('docker',['image','inspect',pythonImage],{stdio:'ignore'}).status===0;
test('real Docker: hashed requirements.txt installs without building from source and runs offline',{timeout:240000,skip:hasPython?false:'pull '+pythonImage+' to run the pip check'},async t=>{
 const root=await temp(t,'started-pip-'),cacheDir=path.join(await temp(t,'started-pip-cache-'),'deps');
 await fs.writeFile(path.join(root,'requirements.txt'),'six==1.16.0 \\\n    --hash=sha256:8abb2f1d86890a2dfb989f9a77cfcfd3e47c2a354b01111771326f8aa26e0254\n');
 await fs.writeFile(path.join(root,'check.py'),'import six, socket, sys\nassert six.PY3\nassert "/deps/python" in sys.path[1] or any(p.startswith("/deps/python") for p in sys.path)\ntry:\n    socket.create_connection(("pypi.org", 443), timeout=2)\n    sys.exit(9)\nexcept OSError:\n    print("pip dependency checks passed")\n');
 const runner=createDockerRunner({image:pythonImage,timeoutMs:20000,dependencies:{cacheDir,caFile,installTimeoutMs:180000}});
 const plan=await runner.plan({cwd:root});assert.equal(plan.ecosystem,'pip');assert.equal(plan.install,'network');
 const r=await runner.execute({cwd:root,program:'python3',args:['check.py'],plan});assert.equal(r.code,0,r.output);assert.match(r.output,/pip dependency checks passed/);assert.equal(r.dependencies.cache,'installed');
 await fs.writeFile(path.join(root,'requirements.txt'),'six==1.16.0 --hash=sha256:'+'0'.repeat(64)+'\n');
 const tampered=await runner.plan({cwd:root});await assert.rejects(runner.execute({cwd:root,program:'python3',args:['check.py'],plan:tampered}),/installation failed/);
});
