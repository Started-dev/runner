import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createDockerRunner,containerArgs} from './docker.js';
import {snapshot,stage} from './snapshot.js';
const temp=async t=>{const p=await fs.mkdtemp(path.join(os.tmpdir(),'runner-test-'));t.after(()=>fs.rm(p,{recursive:true,force:true}));return p;};
const ok=(output='')=>({code:0,signal:null,output,timedOut:false,aborted:false});
test('snapshot omits protected paths, links, binaries and generated dirs',async t=>{
 const root=await temp(t);await fs.writeFile(path.join(root,'a.js'),'export default 42');await fs.writeFile(path.join(root,'.env'),'SECRET');await fs.writeFile(path.join(root,'x.pem'),'SECRET');await fs.writeFile(path.join(root,'binary'),Buffer.from([0,255]));await fs.mkdir(path.join(root,'node_modules'));await fs.writeFile(path.join(root,'node_modules','x'),'skip');await fs.symlink(path.join(root,'.env'),path.join(root,'alias'));await fs.link(path.join(root,'.env'),path.join(root,'hard'));
 const r=await snapshot(root);assert.deepEqual(Object.keys(r.files),['a.js']);assert.equal(r.count,1);assert.equal(r.excluded,6);
});
test('rejects traversal, protected paths, file collisions and oversized snapshots',async()=>{
 for(const p of ['../escape','/absolute','.env','foo/.git/config','a\\b','foo//bar'])await assert.rejects(stage({[p]:'x'}),/snapshot path/);
 await assert.rejects(stage({'a':'x','a/b':'y'}));
 await assert.rejects(stage({'big':'x'.repeat(524289)}),/size limit/);
});
test('container config enforces isolation flags and preserves argv without interpolation',()=>{
 const flags=containerArgs({name:'test',source:'/tmp/source',image:'node:22-bookworm-slim',program:'node',args:['-e','console.log("$HOME; &")']});
 for(const flag of ['--read-only','--network','--cap-drop','--security-opt','--pids-limit','--memory','--memory-swap','--cpus','--init','--no-healthcheck','--log-driver','--user','--pull'])assert.ok(flags.includes(flag),flag);
 assert.equal(flags[flags.indexOf('--network')+1],'none');assert.equal(flags[flags.indexOf('--user')+1],'65532:65532');assert.equal(flags[flags.indexOf('--pull')+1],'never');assert.deepEqual(flags.slice(-3),['node','-e','console.log("$HOME; &")']);assert.match(flags[flags.indexOf('--mount')+1],/target=\/snapshot,readonly$/);
});
test('runner records inspected exit code, discards stage, and cleans up',async t=>{
 const root=await temp(t);await fs.writeFile(path.join(root,'a'),'original');
 const calls=[];let staged;
 const runner=createDockerRunner({invoke:async args=>{calls.push(args[0]);if(args[0]==='create'){staged=args[args.indexOf('--mount')+1].split(',')[1].slice(7);assert.equal(await fs.readFile(path.join(staged,'a'),'utf8'),'original');return ok('id');}if(args[0]==='start')return {...ok('failed test'),code:7};if(args[0]==='inspect')return ok(JSON.stringify({Status:'exited',Running:false,ExitCode:7,Error:''}));return ok();}});
 const r=await runner.execute({program:'node',args:['-e','process.exit(7)'],cwd:root});assert.equal(r.code,7);assert.equal(r.backend,'docker-snapshot');assert.equal(r.snapshot.files,1);assert.deepEqual(calls,['create','start','inspect','rm']);await assert.rejects(fs.access(staged));assert.equal(await fs.readFile(path.join(root,'a'),'utf8'),'original');
});
test('runner does not accept attach success without confirmed exit evidence',async()=>{
 let cleaned=false;const runner=createDockerRunner({invoke:async args=>{if(args[0]==='inspect')return ok(JSON.stringify({Status:'running',Running:true,ExitCode:0}));if(args[0]==='rm')cleaned=true;return ok();}});
 await assert.rejects(runner.runFiles({files:{a:'x'},program:'node',args:[]}),/confirmed exit/);assert.equal(cleaned,true);
});
test('timeout and cancellation still force removal, cleanup failure overrides success',async()=>{
 const calls=[];const runner=createDockerRunner({invoke:async args=>{calls.push(args[0]);return args[0]==='start'?{...ok('partial'),code:null,timedOut:true}:ok();}});
 const r=await runner.runFiles({files:{},program:'node',args:[]});assert.equal(r.timedOut,true);assert.equal(r.code,null);assert.deepEqual(calls,['create','start','rm']);
 const cancelled=createDockerRunner({invoke:async args=>args[0]==='start'?{...ok(),aborted:true}:ok()});await assert.rejects(cancelled.runFiles({files:{},program:'node',args:[]}),/cancelled/);
 const broken=createDockerRunner({invoke:async args=>args[0]==='inspect'?ok(JSON.stringify({Status:'exited',Running:false,ExitCode:0})):args[0]==='rm'?{...ok('failed'),code:1}:ok()});await assert.rejects(broken.runFiles({files:{},program:'node',args:[]}),/cleanup failed/);
});
test('unavailable Docker fails rather than executing a local program',async()=>{
 const runner=createDockerRunner({invoke:async()=>{throw Error('Docker unavailable');}});await assert.rejects(runner.runFiles({files:{},program:'node',args:['-e','throw Error("must not run")']}),/Docker unavailable/);
});
