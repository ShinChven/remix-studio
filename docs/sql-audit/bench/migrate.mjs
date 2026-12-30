import {read,root,connect,verify,create,tsv,timed,journal} from './db.mjs';
import assert from 'node:assert/strict';
const legacy={
37:[
`insert into "User"(id,email,"passwordHash") select 'u'||i,'u'||i||'@bench.invalid','mock' from generate_series(1,100) i`,
`insert into "Project"(id,"userId",name) select 'p'||i,'u'||i,'demo' from generate_series(1,100) i`,
`insert into "Library"(id,"userId",name,type) values('l1','u1','Assistant Skills','text')`,
`insert into "LibraryItem"(id,"libraryId",content,"order") select 'i'||i,'l1','test '||i,i from generate_series(1,500) i`,
...['Job','AlbumItem'].map(t=>`insert into "`+t+`"(id,"userId","projectId",prompt) select 'x'||i,'u'||(i%100+1),'p'||(i%100+1),'test' from generate_series(1,40000) i`),
`insert into "TrashItem"(id,"userId","projectId","projectName") select 'x'||i,'u1','p1','demo' from generate_series(1,5000) i`,
`insert into "ExportTask"(id,"userId",status,data) select 'x'||i,'u'||(i%100+1),case when i%2=0 then 'pending' else 'completed' end,jsonb_build_object('items',jsonb_build_array(repeat('a',500)),'name','test') from generate_series(1,5000) i`],
171:[`insert into "Campaign"(id,"userId",name,"updatedAt") values('c','u1','demo',now())`,
`insert into "Post"(id,"userId","campaignId","updatedAt") select 'p'||i,'u1','c',now() from generate_series(1,2000) i`,
`insert into "PostMedia"(id,"postId","sourceUrl",type) select 'm'||i,'p'||(i%2000+1),'demo','image' from generate_series(1,8000) i`],
212:[`update "User" set "googleDriveRefreshToken"='mock'`,
`insert into "DeliveryTask"(id,"userId","exportTaskId") select 'd'||i,'u'||(i%100+1),'x'||i from generate_series(1,2000) i`],
225:[`insert into "DriveConnection"(id,"userId",provider,"accountId","updatedAt") values('retired','u1','mega','demo',now())`,`update "DeliveryTask" set "driveConnectionId"='retired' where "userId"='u1'`]
};
const statements=read(root+'migrations.tsv').trim().split('\n').slice(1).map(l=>l.split('\t'));
assert.equal(statements.length,404);
for(const purpose of ['base','upgrade']){
 if(journal.databases[purpose])throw Error('Name already used');
 const admin=await connect();try{await create(admin,purpose)}finally{await admin.end()}
 const c=await connect(purpose,true),rows=[];
 try{
  for(const [id,path,a,b,kind,obj] of statements){
   const n=Number(id.slice(4)),q=read(path).split('\n').slice(a-1,+b).join('\n');
   if(purpose==='upgrade')for(const sql of legacy[n]??[]){await verify(c,purpose);await c.query(sql)}
   await verify(c,purpose);
   const size=async()=>Number((await c.query('select coalesce(pg_total_relation_size(to_regclass(quote_ident($1))),0) as size',[obj])).rows[0].size);
   const before=await size();
   const {ms,res}=await timed(c,q);
   rows.push({id,path,start:a,end:b,kind,obj,ms,affected:res.rowCount,object_before:before,object_after:await size()});
  }
 }finally{tsv('migrate-'+purpose+'.tsv',rows);console.log(purpose,rows.length,rows.at(-1)?.id);await c.end()}
}
