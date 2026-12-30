import {connect,verify,sqlId,tsv} from './db.mjs';
const size=process.argv[2];if(!['small','large'].includes(size))throw Error('scale');
const c=await connect('base',true);
const counts={Job:40000,AlbumItem:40000,TrashItem:5000,AlbumItemHdr:6000,LibraryItem:4000,LibraryTrashItem:1000,WorkflowItem:1000,ProjectNote:1000,ExportTask:2000,ProjectImportTask:1000,DeliveryTask:1000,Post:1000,PostMedia:2000,PostExecution:1000,AssistantMessage:2000,User:100,Project:200,Provider:100,Library:200,UserSession:2000,OAuthAccessToken:1000,OAuthAuthorizationCode:1000,PersonalAccessToken:1000,JobBatch:100};
const total=t=>Math.max(t==='User'?11:10,Math.floor((counts[t]||20)/(size==='large'?1:100)));
const key=(t,e='i')=>`'`+t+`'||(`+e+`)::text`;
const hot=t=>['Job','AlbumItem','TrashItem','AlbumItemHdr','WorkflowItem','ProjectNote','ExportTask','JobBatch'].includes(t);
const project=t=>hot(t)?`case when i%4=1 then 1 else (i-1)%`+total('Project')+`+1 end`:'i';
const user=t=>hot(t)||t==='Project'?'(('+project(t)+')-1)%10+1':'(i-1)%10+1';
const literal=(t,f,ty,def,required,ref)=>{
 if(f==='id')return key(t);
 if(f==='userId'&&['InviteRedemption','PostWatermarkSetting','AssistantSetting','AutoTagSetting'].includes(t))return key('User',t==='InviteRedemption'?'case when i>10 then i+1 else i end':'i');
 if(f==='userId'||f==='createdByUserId')return key('User',user(t));
 if(f==='projectId')return key('Project',project(t));
 if(f==='clientId')return key('OAuthClient',t==='OAuthClient'?'i':'(i-1)%10+1');
 if(f==='providerId')return key('Provider',user(t));
 if(f==='albumItemId')return key('AlbumItem');
 if(f==='batchId')return 'NULL';
 if(f==='groupId')return key('ProjectGroup',user(t));
 if(ref)return key(ref,'(i-1)%'+total(ref)+'+1');
 if(t==='_CampaignToSocialAccount')return key(f==='A'?'Campaign':'SocialAccount');
 if(f==='status'){
  if(t==='Job')return "case when i%9=0 then 'failed' when i%31=0 then 'pending' when i%73=0 then 'processing' else 'completed' end";
  if(['ExportTask','DeliveryTask','ProjectImportTask'].includes(t))return "case when i%11=0 then 'processing' when i%5=1 then 'pending' else 'completed' end";
  if(t==='Post')return "'scheduled'";
  if(t==='AlbumItemHdr')return "'ready'";
  if(t==='User')return "'active'";
 }
 if(['deletedAt','rotatedAt','archivedAt','revokedAt'].includes(f)&&!required)return 'NULL';
 if(['nextAttemptAt','scheduledAt','heartbeatAt'].includes(f))return "now()-interval '1 hour'";
 if(f==='createdAt'||f==='updatedAt')return "now()-i*interval '1 second'";
 if(f==='expiresAt')return "now()+interval '1 day'";
 if(f==='tags'&&ty==='jsonb')return "jsonb_build_array('tag'||(i%29),'all','group'||(i%7))";
 if(['imageUrl','optimizedUrl','thumbnailUrl','sourceUrl','gainMapKey','optGainMapKey'].includes(f))return "'User1/'||i||'/"+f+".jpg'";
 if(['imageContexts','audioContexts','videoContexts'].includes(f))return "jsonb_build_array('User1/'||i||'/imageUrl.jpg','User1/'||(i+1)||'/imageUrl.jpg')";
 if(f==='workflowSnapshot'||f==='comfyInputs')return "jsonb_build_array(jsonb_build_object('value','User1/'||i||'/imageUrl.jpg','type','image','prompt',repeat('x',i%320)))";
 if(f==='hdr'&&t==='TrashItem')return "jsonb_build_object('status','ready','gainMapKey','h'||i,'gainMapSize',5000)";
 if(f==='payload'&&t==='ExportTask')return "jsonb_build_object('items',jsonb_build_array(repeat('x',i%500)))";
 if(['gainMapSize','optGainMapSize','size','optimizedSize','thumbnailSize'].includes(f))return 'i+2000';
 if(f==='type'&&['PostMedia','Library','Project','WorkflowItem'].includes(t))return "'image'";
 if(f==='content'||f==='prompt')return "'sample '||i||repeat('z',i%250)";
 if(f==='value'&&ty==='text')return "'User1/'||i||'/imageUrl.jpg'";
 if(f==='refreshToken')return key(f);
 if(def||!required)return 'NULL';
 if(ty==='text')return key(f);
 if(ty==='jsonb')return "'[]'::jsonb";
 if(ty==='timestamp')return 'now()';
 if(ty==='bool')return 'false';
 if(ty==='_text')return "ARRAY[]::text[]";
 return '1';
};
try{
 const fields=(await c.query(`select table_name t,column_name f,udt_name ty,column_default def,is_nullable='NO' req from information_schema.columns where table_schema='public' order by table_name,ordinal_position`)).rows;
 const refs=(await c.query(`select cl.relname t,a.attname f,other.relname dest from pg_constraint k join pg_class cl on cl.oid=k.conrelid join pg_class other on other.oid=k.confrelid join pg_attribute a on a.attrelid=cl.oid and a.attnum=k.conkey[1] where k.contype='f' and cl.relnamespace='public'::regnamespace`)).rows;
 const left=new Set(fields.map(a=>a.t));const stats=[];
 await verify(c,'base');await c.query('BEGIN');
 for(let pass=0;pass<20&&left.size;pass++)for(const t of left){
  if(refs.some(r=>r.t===t&&r.dest!==t&&left.has(r.dest)))continue;
  const before=Number((await c.query('select count(*) n from '+sqlId(t))).rows[0].n);
  const vals=fields.filter(a=>a.t===t).map(({f,ty,def,req})=>[sqlId(f),literal(t,f,ty,def,req,refs.find(r=>r.t===t&&r.f===f)?.dest)]).filter(a=>a[1]!=='NULL');
  const sql='insert into '+sqlId(t)+' ('+vals.map(a=>a[0])+') select '+vals.map(a=>a[1])+' from generate_series('+(before+1)+','+total(t)+') i';
  if(before<total(t)){await verify(c,'base');try{await c.query(sql)}catch(e){console.error(t,e.detail);throw e}}
  left.delete(t);stats.push({table:t,rows:total(t),bytes:Number((await c.query('select pg_total_relation_size($1) n',[sqlId(t)])).rows[0].n)});
 }
 if(left.size)throw Error('unseeded '+[...left]);
 await verify(c,'base');await c.query('COMMIT');
 for(const {table} of stats){await verify(c,'base');await c.query('ANALYZE '+sqlId(table))}
 tsv('seed-'+size+'.tsv',stats);
 console.log(size,stats.length,stats.reduce((a,b)=>a+b.rows,0),(await c.query('select pg_database_size(current_database()) bytes')).rows);
}finally{await c.end()}
