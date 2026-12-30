import {hit} from './hits.mjs';
import {PrismaPg} from '@prisma/adapter-pg';
import {PrismaClient} from '../../../node_modules/.cache/remix-sqlperf/client/index.js';
import {pool,verify,tsv,write,root,read,out} from './db.mjs';
import {build} from './cases.mjs';
import {planInfo,explain,stats,dump} from './measure.mjs';
import {performance} from 'node:perf_hooks';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const [size,mode='full',subset='']=process.argv.slice(2);
const purpose=mode==='candidate'?'index':'base';
const p=pool(purpose),first=await p.connect();await verify(first,purpose);
const cases=await build(first);first.release();
assert.equal(cases.length,952);
const client=new PrismaClient({adapter:new PrismaPg(p),errorFormat:'minimal'});
const files='orm-'+size+'-'+mode;
const rows=[],detailed=[],errors=[],log=[];
const sha=s=>createHash('sha256').update(s).digest('hex').slice(0,16);
let active,buffer;
const wrap=conn=>{
 if(conn.__bench)return;
 conn.__bench=true;
 const query=conn.query.bind(conn);
 conn.query=function(config,...rest){
  if(!buffer||typeof config==='string'||/^(SAVEPOINT|RELEASE|ROLLBACK|BEGIN|COMMIT|SET )/i.test(config.text))return query(config,...rest);
  const t=performance.now(),buf=buffer;
  return query(config,...rest).then(res=>{
   buf.push({sql:config.text,values:config.values,ms:performance.now()-t,rows:res.rowCount});return res
  })
 }
};
p.on('acquire',conn=>{active=conn;wrap(conn)});
const save=()=>{
 tsv(files+'.tsv',rows);tsv(files+'-sql.tsv',detailed);
 write(files+'-errors.json',JSON.stringify(errors,null,2)+'\n');
 dump(files,log)
};
const todo=subset?new Set(subset.split(',').map(Number)):null;
try{
 for(const spec of cases){
  const {id,model,method,args,path,line,end,hash,flags}=spec;if(todo&&!todo.has(id))continue;
  const info={id,path,line,end,model,method,flags,hash};
  const all=[],time=[],plans=[],txTimes=[];let err='',planerr='',n=mode==='probe'?1:30;
  const mutation=/^(update|delete|create|upsert)/.test(method);
  try{
   const t=performance.now();
   await client.$transaction(async tx=>{
    const conn=active;await verify(conn,purpose);
    if(mode==='hits'){await conn.query('SAVEPOINT fixture');await hit(conn,spec)}
    const execute=async()=>{
     buffer=[];
     const start=performance.now();
     try{await tx[model][method](args);return [performance.now()-start,buffer]}finally{buffer=null}
    };
    for(let i=mode==='probe'?0:-3;i<n;i++){
     if(mutation){await verify(conn,purpose);await conn.query('SAVEPOINT replay')}
     const [duration,statements]=await execute();
     if(mutation){await conn.query('ROLLBACK TO replay');await conn.query('RELEASE replay')}
     if(!statements.length)throw Error('No SQL emitted');
     const volume=statements.reduce((s,r)=>s+r.rows,0);
     if(!subset&&(volume>2000||duration>250))n=Math.min(n,3);
     else if(!subset&&(volume>500||duration>70))n=Math.min(n,10);
     if(i>=0){all.push(statements);time.push(duration)}
    }
    if(mode!=='probe'){
     await verify(conn,purpose);await conn.query('SAVEPOINT profiling');
     try{for(const r of all[0])plans.push(await explain(conn,r.sql,r.values))}
     catch(e){planerr=e.message}
     finally{await conn.query('ROLLBACK TO profiling');await conn.query('RELEASE profiling')}
    }
    if(mode==='hits')await conn.query('ROLLBACK TO fixture');
   },{timeout:120000,maxWait:5000});
   txTimes.push(performance.now()-t)
  }catch(e){
   if(e.code==='ERR_ASSERTION')throw e;
   err=e.code||'runtime';errors.push({...info,error:e.message.slice(-520)});
  }
  const first=all[0]||[];
  const samples=first.map((r,j)=>{
   const xs=all.map(v=>v[j]).filter(a=>a?.sql===r.sql).map(a=>a.ms);
   const shape=sha(r.sql),profile=plans[j];
   detailed.push({...info,seq:j+1,shape,binds:r.values.length,...stats(xs),rows:r.rows,...planInfo(profile),plan_error:profile?'':planerr,sql:r.sql});
   return {shape,ms:xs,plan:profile}
  });
  rows.push({...info,...stats(time),statements:first.length,rows:first.reduce((a,r)=>a+r.rows,0),driver_mean_ms:all.length?+(all.flat().reduce((a,r)=>a+r.ms,0)/all.length).toFixed(4):null,run_ms:txTimes[0]?.toFixed(4),error:err,plan_error:planerr});
  log.push({id,args:JSON.parse(JSON.stringify(args,(_,v)=>typeof v==='bigint'?String(v):v)),time,samples});
  if(id%100===0)console.log(id,'errors',errors.length);
 }
}finally{save();console.log(files,rows.length,errors.length,detailed.length);await client.$disconnect();await p.end()}
