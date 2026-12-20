import http from 'node:http';
// Resource measurement. Every field carries measured:true|false and its source; nothing is estimated or defaulted.
// Docker State supplies exit code, OOMKilled and start/finish timestamps after exit. CPU time and peak memory come from
// Engine API stats samples taken while the container runs: the last sample before exit is a lower bound.
const MAX_STATS=1048576;
export function engineStats({socketPath='/var/run/docker.sock',timeoutMs=2000}={}){
 return (name,{signal}={})=>new Promise(resolve=>{
  if(!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(name))return resolve(null);
  const req=http.request({socketPath,path:'/containers/'+encodeURIComponent(name)+'/stats?stream=false&one-shot=true',method:'GET',timeout:timeoutMs,signal,headers:{host:'docker'}},res=>{
   if(res.statusCode!==200){res.resume();return resolve(null);}
   const chunks=[];let size=0;
   res.on('data',c=>{size+=c.length;if(size>MAX_STATS){req.destroy();return resolve(null);}chunks.push(c);});
   res.on('end',()=>{try{resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));}catch{resolve(null);}});
   res.on('error',()=>resolve(null));
  });
  req.on('timeout',()=>{req.destroy();resolve(null);});req.on('error',()=>resolve(null));req.end();
 });
}
const count=n=>Number.isSafeInteger(n)&&n>=0;
// Samples until stop(); at most one request in flight. A sample of a not-yet-started or stopped container (zero CPU) is ignored.
export function startSampler(stats,name,{intervalMs=200,firstMs=25}={}){
 let stopped=false,timer,inflight=Promise.resolve(),samples=0,cpuNs=null,peak=null,peakSource=null;
 const controller=new AbortController();
 const take=()=>{inflight=(async()=>{
  let s;try{s=await stats(name,{signal:controller.signal});}catch{s=null;}
  const total=s?.cpu_stats?.cpu_usage?.total_usage,usage=s?.memory_stats?.usage,max=s?.memory_stats?.max_usage;
  if(count(total)&&total>0){samples++;cpuNs=Math.max(cpuNs??0,total);
   if(count(max)&&max>0){peak=Math.max(peak??0,max);peakSource='cgroup-v1-max-usage';}
   else if(count(usage)&&usage>0){peak=Math.max(peak??0,usage);peakSource??='sampled-usage';}}
 })();inflight.finally(()=>{if(!stopped)timer=setTimeout(take,intervalMs);});};
 timer=setTimeout(take,firstMs);
 return {async stop(){stopped=true;clearTimeout(timer);controller.abort();await inflight.catch(()=>{});return {samples,cpuNs,peakBytes:peak,peakSource};}};
}
// Docker timestamps carry nanoseconds; Date.parse is not relied on for more than millisecond fractions.
export function dockerTime(s){
 const m=typeof s==='string'&&/^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?(Z|[+-]\d\d:\d\d)$/.exec(s);if(!m||m[1].startsWith('0001-'))return null;
 const base=Date.parse(m[1]+m[3]);if(!Number.isFinite(base))return null;
 return base+Number(((m[2]??'')+'000000000').slice(0,9))/1e6;
}
const yes=(value,source,extra={})=>({measured:true,value,source,...extra});
const no=reason=>({measured:false,value:null,reason});
export function measurement({state,hostWallMs,sample,outputBytes,timedOut,outputLimited}){
 const start=dockerTime(state?.StartedAt),end=dockerTime(state?.FinishedAt);
 const wall=start!==null&&end!==null&&end>=start?yes(Math.round(end-start),'docker-state',{bound:'exact'}):Number.isFinite(hostWallMs)?yes(Math.max(0,Math.round(hostWallMs)),'runner-monotonic',{bound:'upper'}):no('no timing evidence');
 return {
  wallMs:wall,
  cpuMs:sample?.samples&&sample.cpuNs!==null?yes(Math.floor(sample.cpuNs/1e6),'docker-engine-stats',{bound:'lower',samples:sample.samples}):no(sample?'no stats sample before exit':'stats sampling unavailable'),
  peakMemoryBytes:sample?.samples&&sample.peakBytes!==null?yes(sample.peakBytes,'docker-engine-stats:'+sample.peakSource,{bound:'lower',samples:sample.samples,includesPageCache:true}):no(sample?'no stats sample before exit':'stats sampling unavailable'),
  oomKilled:typeof state?.OOMKilled==='boolean'?yes(state.OOMKilled,'docker-state',{bound:'exact'}):no('no inspected state'),
  timedOut:yes(Boolean(timedOut),'runner',{bound:'exact'}),
  outputLimited:yes(Boolean(outputLimited),'runner',{bound:'exact'}),
  outputBytes:count(outputBytes)?yes(outputBytes,'runner-attach',{bound:'exact'}):no('output not counted by this executor'),
  exitCode:Number.isInteger(state?.ExitCode)&&state.Status==='exited'?yes(state.ExitCode,'docker-state',{bound:'exact'}):no('no confirmed exit state')
 };
}
