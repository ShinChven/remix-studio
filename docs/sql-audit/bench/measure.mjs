import {read,root,connect,verify,timed,write,tsv} from './db.mjs';
import {gzipSync} from 'node:zlib';
import assert from 'node:assert/strict';
export const sources=read(root+'sources.tsv').trim().split('\n').slice(1).map(s=>{const [kind,path,a,b,op,hash]=s.split('\t');return {kind,path,line:+a,end:+b,op,hash}});
export const lines=(p,a,b)=>read(p).split('\n').slice(a-1,b).join('\n');
export const quant=(xs,p)=>xs.length?+xs.slice().sort((a,b)=>a-b)[Math.ceil(p*xs.length)-1].toFixed(4):null;
export const stats=xs=>({n:xs.length,median_ms:quant(xs,.5),p95_ms:quant(xs,.95),max_ms:quant(xs,1),mean_ms:xs.length?+(xs.reduce((a,b)=>a+b,0)/xs.length).toFixed(4):null});
export const dump=(file,data)=>write(file+'.json.gz',gzipSync(JSON.stringify(data)));
export function planInfo(plan){
 const n=plan?.Plan,idx=new Set(),methods=new Set();
 function walk(p){if(!p)return;methods.add(p['Node Type']);if(p['Index Name'])idx.add(p['Index Name']);p.Plans?.forEach(walk)}
 walk(n);
 return {exec_ms:plan?.['Execution Time'],planning_ms:plan?.['Planning Time'],hits:n?.['Shared Hit Blocks'],reads:n?.['Shared Read Blocks'],dirty:n?.['Shared Dirtied Blocks'],temp:n?.['Temp Written Blocks'],wal:n?.['WAL Bytes'],nodes:[...methods].join('|'),indexes:[...idx].join('|')};
}
export async function explain(c,sql,values){
 const r=await c.query('EXPLAIN (ANALYZE,BUFFERS,WAL,FORMAT JSON) '+sql,values);
 return r.rows[0]['QUERY PLAN'][0]
}
export async function isolated(c,purpose,work){
 await verify(c,purpose);await c.query('BEGIN');try{return await work()}finally{await c.query('ROLLBACK')}
}
export async function measure(c,purpose,{sql,values,info},plans,n=30){
 const xs=[];let plan,affected,err='';
 try{
  const op=async()=>{const {ms,res}=await timed(c,sql,values);affected=res.rowCount;return ms};
  const txn=/^\s*(UPDATE|INSERT|DELETE)|FOR (NO KEY |KEY )?(UPDATE|SHARE)/i.test(sql);
  for(let i=-3;i<n;i++){const ms=txn?await isolated(c,purpose,op):await op();if(i>=0)xs.push(ms)}
  plan=await isolated(c,purpose,()=>explain(c,sql,values));
 }catch(e){if(e.code==='ERR_ASSERTION')throw e;err=e.message;console.error(info.id,err)}
 plans.push({info,sql,params:values,ms:xs,plan,err});
 return {...info,params:values.length,...stats(xs),rows:affected,...planInfo(plan),error:err}
}
const lib='server/db/library-repository.ts',pr='server/db/project-repository.ts';
const template=s=>s.slice(s.indexOf('`')+1,s.lastIndexOf('`'));
const src=['Job','AlbumItem','TrashItem'].flatMap(t=>['imageContexts','videoContexts','audioContexts'].map(f=>template(lines(lib,556,561)).replace(/\$\{Prisma.raw\(.*?\)\}/g,a=>sqlIdentifier(a.includes('table')?t:f))));
function sqlIdentifier(k){return '"'+k+'"'}
for(const [a,b] of [[568,572],[573,576],[577,581]])src.push(template(lines(lib,a,b)));
export function rawCases(size){
 const cases=[],large=size==='large';
 for(const [j,item] of sources.filter(s=>s.kind==='SQL'&&!s.op.includes('client.query')).entries()){
  const {path,line,end}=item,id=j<31?'A'+String(j+1).padStart(2,'0'):'T01';
  for(const mode of (['A01','A07','A23','T01'].includes(id)?['standard']:['standard','loaded'])){
   const hot=mode==='loaded',count=hot?(large?200:10):1;
   const uid=hot?'User1':'User2',pid=hot?'Project1':'Project2';
   const projectIds=Array.from({length:hot?large?20:1:1},(_,i)=>'Project'+(10*i+(hot?1:2)));
   const toId=(t,i)=>t+((hot?1:2)+i*(hot?4:10));
   const records=t=>JSON.stringify(Array.from({length:Math.min(count,t==='TrashItem'&&!large?10:count)},(_,i)=>({id:toId(t,i),imageUrl:'new.jpg',thumbnailUrl:'thumb.jpg',optimizedUrl:'opt.jpg',imageContexts:['new'],audioContexts:[],videoContexts:[],workflowSnapshot:[]})));
   const vars={userId:uid,projectId:pid,libraryId:'Library'+(hot?1:2),libraryIds:hot&&large?['Library1','Library11']:['Library2'],noteId:'ProjectNote2',projectIds,keys:Array.from({length:count},(_,i)=>'User1/'+(1+i*4)+'/imageUrl.jpg'),pattern:hot?'%User1/1%':'%User1/2/%',jobRows:records('Job'),itemRows:records('AlbumItem'),trashRows:records('TrashItem'),destinationProjectId:pid,workerId:'bench',thresholdMinutes:line===2207?5:2,postId:hot?'Post1':'Post2',QUEUE_MONITOR_PAGE_SIZE:25,MEDIA_KEY_PATTERN:'\\.(png|jpg|jpeg|webp|gif|avif|bmp|mp4|m4v|mov|webm|mkv|mp3|wav|m4a|aac|ogg|flac)$',IMAGE_KEY_PATTERN:'\\.(png|jpg|jpeg|webp|gif|avif|bmp)$'};
   if(['A15','A16','A17','A18','A19','A20','A27','A29','A30'].includes(id)&&hot)continue;
   if(id==='A04')vars.userId='User1';
   let sql=id==='A01'?'SELECT 1':template(lines(path,line,end));
   sql=sql.replace("${Prisma.join(sources, ' UNION ALL ')}",src.join(' UNION ALL ')).replace('${HDR_ROW_BYTES}',template(lines(pr,16,20))).replace('${TRASHED_HDR_BYTES}',template(lines(pr,26,32))).replace('${inProjects}',hot?'':'AND "projectId" = ANY(${projectIds}::text[])').replaceAll('${groupId}',hot?'COALESCE(j."providerId", p."providerId")':'j."projectId"');
   const values=[],bind=v=>{assert(v!==undefined);values.push(v);return '$'+values.length};
   sql=sql.replace(/\$\{([^{}]+)\}/g,(_,k)=>{
    if(k==='Prisma.join(ids)')return projectIds.map(bind).join(',');
    if(k.startsWith('['))return bind(['Library1','Library11']);
    return bind(vars[k.replace(/^JSON.stringify\((\w+)\)$/,'$1')])
   });
   cases.push({info:{id,mode,path,line,end},sql,values});
  }
 }
 return cases
}
if(process.argv[1].endsWith('/measure.mjs')){
 const [size,purpose='base']=process.argv.slice(2),c=await connect(purpose),plans=[],rows=[];
 try{for(const spec of rawCases(size))rows.push(await measure(c,purpose,spec,plans))}
 finally{await c.end();const f='raw-'+purpose+'-'+size;tsv(f+'.tsv',rows);dump(f,plans);console.log(f,rows.length,rows.filter(r=>r.error).length)}
}
