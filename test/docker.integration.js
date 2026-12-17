import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createDockerRunner} from '../src/index.js';

test('real Docker: isolated workspace, nonroot, no external NIC, no host socket, readonly snapshot, discarded writes, nonzero exit, timeout',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'started-real-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));await fs.writeFile(path.join(root,'hello.txt'),'hello');await fs.writeFile(path.join(root,'.env'),'private');
 const runner=createDockerRunner({timeoutMs:15000});
 const code=`const fs=require('node:fs'),os=require('node:os'),assert=require('node:assert/strict');assert.equal(process.getuid(),65532);assert.equal(fs.readFileSync('hello.txt','utf8'),'hello');assert.equal(fs.existsSync('.env'),false);assert.equal(fs.existsSync('/var/run/docker.sock'),false);assert.deepEqual(Object.keys(os.networkInterfaces()),['lo']);assert.throws(()=>fs.writeFileSync('/snapshot/hello.txt','no'));fs.writeFileSync('hello.txt','changed');fs.writeFileSync('generated.txt','discard');console.log('isolation checks passed');`;
 const r=await runner.execute({program:'node',args:['-e',code],cwd:root});assert.equal(r.code,0,r.output);assert.match(r.output,/isolation checks passed/);assert.equal(await fs.readFile(path.join(root,'hello.txt'),'utf8'),'hello');await assert.rejects(fs.access(path.join(root,'generated.txt')));
 const failure=await runner.execute({program:'node',args:['-e','process.exit(7)'],cwd:root});assert.equal(failure.code,7);
 const timeout=await createDockerRunner({timeoutMs:1000}).execute({program:'node',args:['-e','setInterval(()=>{},1000)'],cwd:root});assert.equal(timeout.timedOut,true);assert.equal(timeout.code,null);
});
