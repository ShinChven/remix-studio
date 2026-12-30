import {PrismaPg} from '@prisma/adapter-pg';
import {PrismaClient} from '../../../node_modules/.cache/remix-sqlperf/client/index.js';
import {pool,verify,tsv} from './db.mjs';
import {build} from './cases.mjs';
import {rawCases,sources,stats,dump} from './measure.mjs';
import {performance} from 'node:perf_hooks';
const size=process.argv[2],p=pool('base'),c=await p.connect();await verify(c,'base');
const cases=await build(c);c.release();
const client=new PrismaClient({adapter:new PrismaPg(p)});
const raws=rawCases(size).filter(r=>r.info.mode==='standard');
const result=[],samples=[],rollback=new Error('intentional sample rollback');
let conn;p.on('acquire',v=>conn=v);
try{
 for(const [i,s] of sources.filter(s=>s.kind==='transaction').entries()){
  const id=i+1,steps=[...cases,...raws.map(r=>({...r,...r.info}))].filter(r=>r.path===s.path&&r.line>=s.line&&r.end<=s.end).sort((a,b)=>a.line-b.line);
  if(id===12)steps.push(cases[218]);
  if(id===19)for(const line of [157,165])steps.splice(steps.findIndex(r=>r.line===line),1);
  if(id===4)steps.push(cases[149]);
  const xs=[];let err='',n=30;
  for(let k=-3;k<n;k++){
   let duration=0;
   const t=performance.now();
   try{await client.$transaction(async tx=>{
    const start=performance.now();await verify(conn,'base');duration=performance.now()-start;
    for(const r of steps){
     if(r.sql)await conn.query(r.sql,r.values);
     else await tx[r.model][r.method](r.args)
    }
    throw rollback
   },{timeout:60000,...(id===3?{isolationLevel:'Serializable'}:{})})}
   catch(e){if(e!==rollback){if(e.code==='ERR_ASSERTION')throw e;err=e.message.split('\n').at(-1);break}}
   const ms=performance.now()-t-duration;
   if(ms>150)n=5;
   if(k>=0)xs.push(ms);
  }
  result.push({id,path:s.path,line:s.line,end:s.end,steps:steps.map(r=>r.id).join(','),...stats(xs),error:err});
  samples.push({id,xs});
  console.log(id,xs.length,err)
 }
}finally{tsv('transactions-'+size+'.tsv',result);dump('transactions-'+size,samples);await client.$disconnect();await p.end()}
