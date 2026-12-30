import {parse} from '@babel/parser';
import {read,root,sqlId} from './db.mjs';
import {sources} from './measure.mjs';
import {Prisma} from '../../../node_modules/.cache/remix-sqlperf/client/index.js';
import assert from 'node:assert/strict';
const meta=Object.fromEntries(Prisma.dmmf.datamodel.models.map(m=>[m.name,Object.fromEntries(m.fields.map(f=>[f.name,f]))]));
const schema=read('prisma/schema.prisma'),models=Object.fromEntries([...schema.matchAll(/^model (\w+) \{(.*?)^\}/gms)].map(m=>[m[1],m[2]]));
const defs={},calls=new Map(),paths=new Set(sources.filter(x=>x.kind==='ORM').map(x=>x.path));
for(const path of paths){
 const source=read(path),ast=parse(source,{sourceType:'unambiguous',plugins:['typescript']});
 function walk(n){
  if(n.type==='VariableDeclarator'&&n.init&&/^(SAFE_SOCIAL_ACCOUNT_SELECT|MONITOR_|ITEM_SELECT|PUBLIC_FIELDS|albumSelect|mediaSum)/.test(n.id.name))defs[n.id.name]=n.init;
  if(n.type==='FunctionDeclaration'&&['albumItemSelect','libraryItemSelect'].includes(n.id?.name))defs[n.id.name]=n.body.body[0].argument;
  if(n.type==='CallExpression'||n.type==='OptionalCallExpression'){
   const callee=n.callee.expression && n.callee.type==='TSAsExpression'?n.callee.expression:n.callee;const op=source.slice(callee.start,callee.end);
   calls.set([path,n.loc.start.line,n.loc.end.line,op].join(':'),n)
  }
  for(const v of Object.values(n)){if(Array.isArray(v)){for(const o of v)if(o?.type)walk(o)}else if(v?.type)walk(v)}
 }walk(ast)
}
const unwrap=n=>['TSAsExpression','TSSatisfiesExpression','TSNonNullExpression','ParenthesizedExpression'].includes(n?.type)?unwrap(n.expression):n;
const name=p=>p.key?.name??p.key?.value;
export async function build(c){
 const sample={};
 for(const t of Object.keys(meta)){
  const clause=t==='ProviderUploadCache'?'where "providerId"=\'Provider2\'':t==='SystemSetting'?'where key=\'key2\'':'where id=\''+t+'2\'';
  sample[t]=(await c.query('select * from '+sqlId(t)+' '+clause+' limit 1')).rows[0];assert(sample[t],t)
 }
 return sources.filter(s=>s.kind==='ORM').sort((a,b)=>Number(a.path.endsWith('library-repository.ts')&&[330,622].includes(a.line))-Number(b.path.endsWith('library-repository.ts')&&[330,622].includes(b.line))).map((spec,i)=>{
  const {path,line,end,op}=spec,node=calls.get([path,line,end,op].join(':'));assert(node,op);
  const id=i+1,[model,method]=op.split('.').slice(-2),table=model[0].toUpperCase()+model.slice(1);
  const note=new Set(),row=sample[table];
  function scalar(t,key,idx=2){
   const f=meta[t]?.[key],r=sample[t]?.[key];
   if(key==='id')return t+idx;
   if(f?.type==='BigInt')return BigInt(r??123);
   if(f?.type==='Json')return r??['all'];
   if(r!=null)return r;
   if(f?.type==='DateTime')return new Date('2026-12-01');
   if(f?.type==='Boolean')return false;
   if(['Float','Int'].includes(f?.type))return 1;
   return key+'2'
  }
  function scope(t,k){
   note.add('scope');
   const userId='User2',projectId='Project2',libraryId='Library2',w={userId};
   if(t==='User')return {email:{contains:'email',mode:'insensitive'}};
   if(t==='LibraryItem')return [152,153].includes(id)?{libraryId,id:{in:['LibraryItem2']}}:id===164?{library:{userId}}:{libraryId,library:{userId}};
   if(t==='AssistantConversation')return {userId,archivedAt:null,OR:[{title:{contains:'sample',mode:'insensitive'}},{messages:{some:{content:{contains:'sample',mode:'insensitive'}}}}]};
   if(t==='Project')return {userId,deletedAt:null};
   if(t==='ProjectNote')return {userId,projectId};
   if([209,210,211].includes(id))return {userId,projectId:{in:[projectId]}};
   if(t==='Job'&&id>=514&&id<=520)return {userId,status:k==='activeWhere'?{in:['pending','processing']}:'failed',project:{deletedAt:null}};
   if(t==='Job'||t==='AlbumItem')return {userId,projectId,...([225,226].includes(id)?{status:'completed'}:{})};
   if(t==='Post'&&id>=599&&id<=605)return {userId,campaignId:'Campaign2'};
   return meta[t].userId?w:{id:t+'2'}
  }
  function payload(t,n,create,j=0){
   n=unwrap(n);
   if(n?.type!=='ObjectExpression'||n.properties.some(p=>p.type==='SpreadElement'))note.add('payload');
   const fields=n?.properties?.map(name).filter(k=>meta[t][k]?.kind==='scalar')??[];
   const out={};
   const mandatory=Object.entries(meta[t]).filter(([k,f])=>f.kind==='scalar'&&sample[t][k]!=null&&models[t].split('\n').some(l=>l.trim().split(/\s+/)[0]===k&&!l.includes('@default')&&!l.trim().split(/\s+/)[1]?.includes('?'))).map(([k])=>k);
   if(create)fields.push(...mandatory);
   if(!fields.length||fields.every(k=>k==='id'||k==='userId')){
    const key=['status','name','title','content','updatedAt','lastUsedAt','value','expiresAt','size','tokenHash','position','description','tags','modelId'].find(k=>meta[t][k]);
    if(key)fields.push(key)
   }
   for(const k of fields){
    let val=scalar(t,k);
    if(k==='id'&&create)val='bench-new-'+t+j;
    if(create&&['email','code','codeHash','credentialId','token','tokenHash','refreshToken','deviceCodeHash','userCode','endpoint','name','accountId','entityId'].includes(k))val='new-'+k+j;
    if(k==='albumItemId'&&create)val='AlbumItem'+((process.argv[2]==='large'?9002:92)+j);
    if(k==='batchId')val='JobBatch2';
    if(k==='userId'&&create&&t==='InviteRedemption')val='User11';
    if(k==='clientId'&&create&&t==='OAuthClient')val='new-client';
    if(k==='usedByUserId')val='User2';
    if(k==='createdByUserId')val='User2';
    if(k==='agentId')val='AssistantAgent2';
    if(k==='conversationId')val='AssistantConversation2';
    if(k==='providerId')val='Provider2';
    if(k==='driveConnectionId')val='DriveConnection2';
    if(k==='productId')val='Product2';
    if(k==='storeId')val='Store2';
    if(k==='groupId')val='ProjectGroup2';
    if(k==='jobId')val='Job2';
    if(k==='imageContexts')val=['User2/img.jpg'];
    if(k==='key'&&create)val='new-key'+j;
    const prop=n?.properties?.find(p=>name(p)===k),v=unwrap(prop?.value);
    if(['BooleanLiteral','NumericLiteral'].includes(v?.type)&&meta[t][k].type!=='BigInt')val=v.value;
    if(v?.type==='StringLiteral'&&['status','type','role'].includes(k))val=v.value;
    if(v?.type==='NullLiteral'&&!mandatory.includes(k)&&!create)val=meta[t][k].type==='Json'?Prisma.DbNull:null;
    if(v?.type==='ObjectExpression'&&v.properties.some(p=>['increment','decrement'].includes(name(p))))val={[name(v.properties[0])]:1};
    out[k]=val;
   }
   if(n?.properties?.some(p=>name(p)==='socialAccounts'))out.socialAccounts={[create?'connect':'set']:[{id:'SocialAccount2'}]};
   return out
  }
  function tree(raw,t,key='',ctx='',field=''){
   let n=unwrap(raw);const ref=n?.type==='CallExpression'?n.callee.name:n?.name;
   if(['createdRange','pageWhere'].includes(ref))return {};
   if(defs[ref])return tree(defs[ref],t,key,ctx,field);
   if(n?.type==='ConditionalExpression'){note.add('branch');return tree(n.consequent,t,key,ctx,field)}
   if(!ctx&&(key==='data'||key==='create'||key==='update')){
    const create=key==='create'||method.startsWith('create');
    if(method==='createMany'){note.add('batch');return [payload(t,n?.elements?.[0]??n?.arguments?.[0]?.body,true)]}
    return payload(t,n,create)
   }
   if(key==='where'&&n?.type!=='ObjectExpression')return scope(t,ref);
   if(key==='take')return n.type==='NumericLiteral'?n.value:25;
   if(key==='skip')return 0;
   if(key==='cursor')return {id:t+'2'};
   if(key==='orderBy'&&!['ArrayExpression','ObjectExpression'].includes(n?.type)){note.add('sort');return meta[t].createdAt?[{createdAt:'desc'},{id:'desc'}]:{id:'asc'}}
   if(n?.type==='ObjectExpression'){
    const o={};
    for(const p of n.properties){
     if(p.type==='SpreadElement'){
      note.add('spread');let v=unwrap(p.argument);if(v.type==='ConditionalExpression')v=unwrap(v.consequent);
      if(v.type==='ObjectExpression')Object.assign(o,tree(v,t,'',ctx));
      else if(v.type==='CallExpression'&&v.callee.property?.name==='mediaWhere')Object.assign(o,mediaFilter());
      continue
     }
     const k=p.computed?'createdAt':name(p);if(!k)continue;
     const f=meta[t]?.[k],nt=f?.kind==='object'?f.type:t;
     const nc=['where','include','select','omit','orderBy','_sum','_count','_max','_min'].includes(k)?k:ctx;
     o[k]=tree(p.value,nt,k,nc,f?k:field);
    }return o
   }
   if(n?.type==='ArrayExpression')return n.elements.slice(0,30).filter(x=>x&&x.type!=='SpreadElement').map(x=>tree(x,t,'',ctx,field));
   if(n?.type==='NullLiteral')return null;
   if(['BooleanLiteral','StringLiteral','NumericLiteral'].includes(n?.type)){
    if(ctx==='where'&&n.type==='StringLiteral'&&field&&/^(id|.*Id|tokenHash|email|key|code)$/.test(field))return scalar(t,field);
    return n.value
   }
   if(ctx==='orderBy')return 'desc';
   if(key==='_sum')return {size:true,optimizedSize:true,thumbnailSize:true};
   if(['include','omit','select','_sum','_count','_max','_min'].includes(ctx)){if(['select','include','omit'].includes(key)){note.add('projection');return undefined}return true}
   if(key==='mode')return 'insensitive';
   if(key==='distinct')return ['id'];
   if(key==='OR'||key==='AND'){note.add('filter');return [{id:t+'2'}]}
   if(key==='in'||key==='notIn')return field==='status'?['pending','processing']:[scalar(t,field)];
   if(key==='array_contains')return ['all'];
   if(key==='contains')return 'sample';
   if(key==='startsWith')return t;
   if(n?.type==='Identifier'&&ref==='undefined')return undefined;
   if(n?.type==='NewExpression'&&n.callee?.name==='Date')return new Date();
   if(ctx==='where'&&meta[t]&&!meta[t][field]&&key==='project')return {userId:'User2',deletedAt:null};
   if(ctx==='where'&&meta[t]?.[field]?.kind==='object')return {userId:'User2'};
   if(ctx==='where'&&field)return scalar(t,field);
   note.add('indirect');return undefined
  }
  function mediaFilter(){return {imageUrl:{not:null},NOT:{imageUrl:{startsWith:'data:'}},OR:'png jpg jpeg webp gif avif bmp mp4 m4v mov webm mkv mp3 wav m4a aac ogg flac'.split(' ').map(e=>({imageUrl:{endsWith:'.'+e,mode:'insensitive'}}))}}
  const args=node.arguments.length?tree(node.arguments[0],table):{};
  if([415,419].includes(id))Object.assign(args.where,{userId:'User2',deletedAt:null});
  if([240,241].includes(id))args.where.id='AlbumItem2';
  if(id===241)args.data={imageUrl:'User2/new.jpg'};
  if([238,239].includes(id))Object.assign(args.data,{imageUrl:'User2/demo.jpg',size:2000n,imageContexts:['ref.jpg'],tags:['all'],prompt:'sample'});
  if([219,273,274].includes(id))args.data=Array.from({length:10},(_,j)=>({...args.data[0],id:'new-'+table+j,prompt:'example',imageContexts:['User2/image.jpg'],tags:['all'],workflowSnapshot:undefined,providerId:'Provider2',createdAt:new Date(),...(id===274?{imageUrl:'User2/demo.jpg'}:{status:'draft',workflowSnapshot:[{type:'image',value:'User2/image.jpg'}]})}));
  if([388,391,566,569].includes(id))args.data.socialAccounts={[method==='create'?'connect':'set']:[{id:'SocialAccount2'}]};
  if(id===952)args.where={library:{userId:'User2'}};
  if(id>=951)args.orderBy=[{createdAt:'desc'},{id:'asc'}];
  if([417,418].includes(id))Object.assign(args.where,mediaFilter());
  return {id,model,method,table,args,flags:[...note].join('|')||'inline',...spec}
 })
}
