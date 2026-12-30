import pg from 'pg';
import fs from 'node:fs';
import {execFileSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {performance} from 'node:perf_hooks';
export const root='docs/sql-audit/', out=root+'results/';
export const read=f=>fs.readFileSync(f,'utf8'), write=(f,data)=>fs.writeFileSync(out+f,data);
export const tsv=(name,rows)=>{if(!rows.length)return;const keys=Object.keys(rows[0]);write(name,[keys.join('\t'),...rows.map(r=>keys.map(k=>String(r[k]??'').replace(/[\t\r\n]/g,' ')).join('\t'))].join('\n')+'\n')};
export const run='2612282239', prefix='remix_studio_sqlperf_'+run+'_';
const target='remix-studio-qa-postgres',host='127.0.0.1',port=5439,user='postgres';
const meta=JSON.parse(execFileSync('docker',['inspect',target]))[0];
assert.equal(meta.Config.Image,'postgres:17-alpine');
assert.deepEqual(meta.NetworkSettings.Ports['5432/tcp'],[{HostIp:host,HostPort:String(port)}]);
const password=meta.Config.Env.find(e=>e.startsWith('POSTGRES_PASSWORD=')).slice(18);
const file=out+'ownership.json';
export let journal=fs.existsSync(file)?JSON.parse(read(file)):{host,port,run,databases:{}};
const save=()=>write('ownership.json',JSON.stringify(journal,null,2)+'\n');
const valid=purpose=>{assert(['base','upgrade','index','restore','test'].includes(purpose));return prefix+purpose};
export const sqlId=v=>pg.escapeIdentifier(v);
const cfg=(db,migrate=false)=>({host,port,user,password,database:db,application_name:'remix-sqlperf-'+run,connectionTimeoutMillis:4000,statement_timeout:migrate?120000:30000,lock_timeout:3000});
export async function verify(c,purpose){
 const db=purpose?valid(purpose):'postgres';
 assert.equal(c.host,host);assert.equal(c.port,port);assert.equal(c.database,db);
 const {rows:[r]}=await c.query(`select current_database() as name,current_user as role,host(inet_server_addr()) as addr,inet_server_port() as port,pg_postmaster_start_time() as boot,current_setting('server_version') as ver,oid::int,pg_get_userbyid(datdba) as owner from pg_database where datname=current_database()`);
 assert.equal(r.name,db);assert.equal(r.role,user);assert.equal(r.addr,'172.17.0.3');assert.equal(r.port,5432);assert.equal(r.boot.toISOString(),'2026-12-21T21:57:44.071Z');assert.equal(r.ver,'17.9');
 if(purpose){let item=journal.databases[purpose];assert(item&&!item.dropped&&item.oid===r.oid&&item.owner===r.owner&&item.name===db)}
 return r;
}
export async function connect(purpose,migrate=false){
 if(purpose)assert(journal.databases[purpose]&&!journal.databases[purpose].dropped);
 const c=new pg.Client(cfg(purpose?valid(purpose):'postgres',migrate));await c.connect();await verify(c,purpose);return c
}
export function pool(purpose){assert(journal.databases[purpose]&&!journal.databases[purpose].dropped);return new pg.Pool({...cfg(valid(purpose)),max:1})}
export async function timed(c,q,params){
 const start=performance.now();const res=await c.query(q,params);return {ms:+(performance.now()-start).toFixed(4),res}
}
async function lookup(c,purpose){
 await verify(c);
 const db=valid(purpose);
 const {rows:[r]}=await c.query(`select datname as name,oid::int,pg_get_userbyid(datdba) as owner, (select count(*)::int from pg_stat_activity where datname=$1) as sessions from pg_database where datname=$1`,[db]);
 return r;
}
export async function create(c,purpose){
 const db=valid(purpose);
 assert(!journal.databases[purpose]);assert(!await lookup(c,purpose),'Name collision');
 if(purpose==='index')await ownedIdle(c,'base');
 const q='CREATE DATABASE '+sqlId(db)+(purpose==='restore'?' OWNER '+sqlId(user):purpose==='index'?' TEMPLATE '+sqlId(valid('base')):'');
 const {ms}=await timed(c,q);const r=await lookup(c,purpose);assert.equal(r.owner,user);assert.equal(r.sessions,0);
 journal.databases[purpose]={...r,create_ms:ms};save();return ms
}
async function ownedIdle(c,purpose){
 const r=await lookup(c,purpose),item=journal.databases[purpose];assert(r&&item&&!item.dropped&&item.name===r.name&&item.oid===r.oid&&item.owner===r.owner&&r.owner===user&&r.sessions===0,'Unexpected target or active connection');
}
export async function drop(c,purpose){
 await ownedIdle(c,purpose);
 const {ms}=await timed(c,'DROP DATABASE IF EXISTS '+sqlId(valid(purpose))+(purpose==='test'?' WITH (FORCE)':''));
 assert(!await lookup(c,purpose));Object.assign(journal.databases[purpose],{dropped:true,drop_ms:ms});save();return ms
}
export async function admin(){
 const c=await connect(),rows=[];
 try{
  for(const purpose of ['restore','test']){
   const restore=purpose==='restore',src=restore?'docker/restore.sh':'tests/support/integration-global-setup.ts';
   rows.push({src,line:restore?91:24,op:'create',ms:await create(c,purpose),rows:''});
   if(restore){
    const idle=await connect(purpose);idle.on('error',()=>{});
    const done=new Promise(resolve=>idle.once('end',resolve));
    const db=valid(purpose),r=await lookup(c,purpose);
    assert.equal(r.sessions,1);assert.equal(r.oid,journal.databases[purpose].oid);
    const {ms,res}=await timed(c,`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid() AND pid=$2 AND state='idle' AND application_name=$3 AND datid=$4`,[db,idle.processID,'remix-sqlperf-'+run,r.oid]);
    assert.equal(res.rows[0]?.pg_terminate_backend,true);await done;
    rows.push({src,line:75,op:'terminate-own-idle',ms,rows:1});
   }
   rows.push({src,line:restore?83:23,op:'drop',ms:await drop(c,purpose),rows:''});
  }
  tsv('admin.tsv',rows);
 }finally{await c.end()}
}
if(process.argv[1].endsWith('/db.mjs')){
 const action=process.argv[2];
 if(action==='admin')await admin();
 else if(action==='cleanup'){
  const c=await connect();
  try{for(const [p,v] of Object.entries(journal.databases))if(!v.dropped)console.log(p,await drop(c,p));
   console.log('remaining', (await c.query('select count(*) as n from pg_database where starts_with(datname,$1)',[prefix])).rows[0].n)
  }finally{await c.end()}
 }
}
