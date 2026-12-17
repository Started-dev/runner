import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createRunnerServer} from './server.js';
const secret='test-secret-abcdefghijklmnopqrstuvwxyz';
test('HTTP runner requires auth and explicit argv/approval, reports real backend result',async t=>{
 assert.throws(()=>createRunnerServer({secret:''}),/RUNNER_SHARED_SECRET/);
 let invoked=0;const runner={runFiles:async input=>{invoked++;assert.equal(input.program,'node');assert.equal(input.files.a,'value');return {code:9,signal:null,timedOut:false,output:'failure',backend:'docker-snapshot'};}};
 const s=createRunnerServer({secret,runner});await new Promise(r=>s.listen(0,'127.0.0.1',r));t.after(()=>s.close());const url='http://127.0.0.1:'+s.address().port;
 const body={kit:{tools:{deny:['wallet.sign']}},command:{program:'node',args:['-v']},confirm:true,files:{a:'value'}};
 const send=(v,auth=true)=>fetch(url+'/v1/sessions',{method:'POST',headers:{'content-type':'application/json',...(auth?{authorization:'Bearer '+secret}:{})},body:JSON.stringify(v)});
 assert.equal((await send(body,false)).status,401);assert.equal((await send({...body,confirm:false})).status,403);assert.equal((await send({...body,command:'node -v'})).status,400);assert.equal((await send({...body,files:{'../x':'x'}})).status,400);assert.equal(invoked,0);
 const result=await send(body);assert.equal(result.status,202);const {id}=await result.json();const finished=await (await fetch(url+'/v1/sessions/'+id,{headers:{authorization:'Bearer '+secret}})).json();assert.equal(finished.status,'failed');assert.equal(finished.exitCode,9);assert.equal(invoked,1);
});
