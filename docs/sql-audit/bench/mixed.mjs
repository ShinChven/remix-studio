import {connect,verify,timed,tsv} from './db.mjs';
import {stats,dump,rawCases} from './measure.mjs';
import {performance} from 'node:perf_hooks';
import assert from 'node:assert/strict';
const raw=rawCases('large');
const get=(id,mode='loaded')=>raw.find(r=>r.info.id===id&&r.info.mode===mode)||raw.find(r=>r.info.id===id);
const mix='A08 A09 A31 A21 A08 A24 A25 A26 A08 A09 A31 A22 A08 A06 A10 A11 A08 A09 A31 A08'.split(' ').map(x=>get(x));
const summary=[],parts=[],observations=[];
for(const workers of [1,4,8]){
 const clients=[];
 try{
  for(let j=0;j<workers;j++)clients.push(await connect('base'));
  for(const c of clients)await verify(c,'base');
  const pids=clients.map(c=>c.processID);
  for(const kind of ['mixed','note','claim']){
   const queries=kind==='mixed'?mix:[get(kind==='note'?'A07':'A15')];
   const data=[];let blocked=0,duplicates=0,empty=0,errors=0,elapsed=0;
   if(kind==='mixed'){
    let idx=0;
    const go=async(c,n,warm)=>{
     while(idx<n){
      const seq=idx++,{sql,values,info}=queries[seq%queries.length];
      try{const {ms,res}=await timed(c,sql,values);if(!warm)data.push({id:info.id,ms,rows:res.rowCount})}catch(e){errors++;console.error(e.code)}
     }
    };
    await Promise.all(clients.map(c=>go(c,3*queries.length,true)));
    idx=0;const start=performance.now();await Promise.all(clients.map(c=>go(c,30*queries.length,false)));elapsed=performance.now()-start;
   }else{
    const {sql,values,info}=queries[0];
    for(let i=-3;i<30;i++){
     await Promise.all(clients.map(async c=>{await verify(c,'base');await c.query('BEGIN')}));
     const start=performance.now();
     const ids=[];
     await Promise.all(clients.map(async(c,j)=>{
      try{
       const {ms,res}=await timed(c,sql,kind==='note'?values:['worker'+j]);
       if(i>=0){
        data.push({id:info.id,ms,rows:res.rowCount});
        if(!res.rowCount)empty++;
        if(res.rowCount)ids.push(res.rows[0].id);
       }
       if(kind==='note'&&ids.length===1&&workers>1){
        const r=await c.query(`select count(*)::int n from pg_stat_activity where pid=any($1::int[]) and datname=current_database() and wait_event_type='Lock'`,[pids]);
        blocked+=r.rows[0].n;
       }
      }catch(e){errors++;console.error(e.code)}
      finally{if(kind==='note')await c.query('ROLLBACK')}
     }));
     if(i>=0){elapsed+=performance.now()-start;if(kind==='claim')duplicates+=ids.length-new Set(ids).size}
     if(kind==='claim')await Promise.all(clients.map(c=>c.query('ROLLBACK')));
    }
   }
   const sum=data.reduce((s,r)=>s+r.ms,0);
   for(const id of new Set(data.map(r=>r.id))){
    const xs=data.filter(r=>r.id===id).map(r=>r.ms);
    parts.push({kind,workers,id,...stats(xs),share_pct:+(100*xs.reduce((a,b)=>a+b,0)/sum).toFixed(3)})
   }
   const row={kind,workers,...stats(data.map(r=>r.ms)),elapsed_ms:+elapsed.toFixed(2),qps:+(data.length*1000/elapsed).toFixed(2),blocked,duplicates,empty,errors};summary.push(row);observations.push({kind,workers,data});
   console.log(kind,workers,row.qps,'p95',row.p95_ms,'errors',errors);
   assert.equal(errors,0);
  }
 }finally{await Promise.all(clients.map(c=>c.end()));tsv('concurrency.tsv',summary);tsv('mix-cost.tsv',parts);dump('concurrency',observations)}
}
