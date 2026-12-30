import {connect,verify,create,sqlId,tsv,read,root,timed} from './db.mjs';
import {measure,rawCases,dump} from './measure.mjs';
import {performance} from 'node:perf_hooks';
import assert from 'node:assert/strict';
const refs=[['Job','providerId','Provider99'],['ExportTask','projectId','Project199'],['OAuthAuthorizationCode','userId','User99'],['OAuthAccessToken','clientId','OAuthClient19'],['DeliveryTask','productId','Product19'],['Project','groupId','ProjectGroup19']];
const extra=[['AlbumItem','userId','projectId','createdAt DESC','id DESC'],['Job','userId','status','projectId','createdAt DESC','id DESC'],['TrashItem','userId','projectId']];
const redundant=read(root+'migrations.tsv').split('\n').filter(l=>l.includes('Duplicates unique B-tree')).map(l=>l.split('\t')[5]);
assert.equal(redundant.length,7);
const a=await connect();try{await create(a,'index')}finally{await a.end()}
const c=await connect('index');
const costs=[],changes=[],plans=[];
const bytes=async name=>Number((await c.query('select pg_relation_size($1) bytes',[sqlId(name)])).rows[0].bytes);
const test=async stage=>{
 for(const [t,f,v] of refs){
  const spec={info:{stage,id:'fk-'+t,mode:f},sql:'SELECT 1 FROM '+sqlId(t)+' WHERE '+sqlId(f)+'=$1 FOR KEY SHARE',values:[v]};
  costs.push(await measure(c,'index',spec,plans));
  spec.info={stage,id:'fk-hit-'+t,mode:f};spec.values=[(await c.query('select '+sqlId(f)+' v from '+sqlId(t)+' where '+sqlId(f)+' is not null limit 1')).rows[0].v];costs.push(await measure(c,'index',spec,plans));
 }
 for(const name of redundant){
  const [t,f]=name.split('_'),v=(await c.query('select '+sqlId(f)+' v from '+sqlId(t)+' limit 1')).rows[0].v;
  costs.push(await measure(c,'index',{info:{stage,id:'unique-'+name,mode:'read'},sql:'SELECT id FROM '+sqlId(t)+' WHERE '+sqlId(f)+'=$1',values:[v]},plans));
  const q='UPDATE '+sqlId(t)+' SET '+sqlId(f)+'='+sqlId(f)+"||'-tmp' WHERE "+sqlId(f)+'=$1';
  if(f!=='userId')costs.push(await measure(c,'index',{info:{stage,id:'unique-'+name,mode:'write'},sql:q,values:[v]},plans));
 }
 for(const r of rawCases('large').filter(s=>s.info.mode==='loaded'&&['A06','A08','A09','A12','A13','A14','A22','A24','A25','A26','A31'].includes(s.info.id))){
  costs.push(await measure(c,'index',{...r,info:{stage,id:r.info.id,mode:r.info.mode}},plans))
 }
};
try{
 await test('before');
 for(const name of redundant){
  const size=await bytes(name);await verify(c,'index');const {ms}=await timed(c,'DROP INDEX '+sqlId(name));changes.push({name,ms,bytes:-size,keys:'redundant'})
 }
 for(const [t,...keys] of [...refs.map(([t,f])=>[t,f]),...extra]){
  const name='bench_'+t+'_'+keys.length;
  const expr=keys.map(k=>sqlId(k.split(' ')[0])+(k.endsWith(' DESC')?' DESC':'')).join(',');
  await verify(c,'index');const {ms}=await timed(c,'CREATE INDEX '+sqlId(name)+' ON '+sqlId(t)+' ('+expr+')');
  changes.push({name,ms,bytes:await bytes(name),keys:keys.join(',')})
 }
 await test('after');
}finally{tsv('index-changes.tsv',changes);tsv('index-comparison.tsv',costs);dump('index-comparison',plans);await c.end();console.log(costs.length,'measured',costs.filter(r=>r.error).length,'errors')}

