// Per-case state setup inside the caller's disposable savepoint.
import {sqlId} from './db.mjs';
export async function hit(c,{id,table,args}){
 const set=async (assign,where='id=$1',param=table+'2')=>c.query('UPDATE '+sqlId(table)+' SET '+assign+' WHERE '+where,[param]);
 const w=args.where;
 if([34,442,718,733].includes(id))await set(`"expiresAt"=now()-interval '2 days'`,id===718?'"providerId"=$1':'id=$1',id===718?'Provider2':table+'2');
 if(id===91)await set(`role='tool',"toolCallId"='toolCallId2'`);
 if([96,100,102].includes(id))await set(`"agentId"=null,"status"='pending',"expiresAt"=now()`+(id===102?"-interval '2 days'":"+interval '3 days'"));
 if([220,345,521].includes(id))await set("status='failed'");
 if(id===249)await set("value='sample'");
 if([295,297,298,662].includes(id))await set('"deletedAt"=now()');
 if(id===304)await set("size=null,status='completed'");
 if([364,366,368].includes(id))await set('"autoResume"=true,"notifiedAt"=null');
 if([377,692].includes(id))w.project.type.in=['image','video','comfyui','civitai'];
 if([425,730].includes(id))await set(`"tokenHash"='tokenHash2'`);
 if(id===427)await set("kind='dlna'");
 if(id===446)await set("status='approved'");
 if([480,481,526].includes(id))await set(`status='processing',"taskId"='synthetic'`);
 if(id===525)await set(`status='processing',"taskId"=null`);
 if([529,545,546,548].includes(id))await set("status='processing'");
 if([537,541].includes(id))await set("status='failed'");
 if([542,543].includes(id))await set("status='pending'");
 if([557,563].includes(id))await set("status='completed'");
 if(id===558)await set(`status='posted',"publishedAt"='2026-12-01'`);
 if(id===613)w.scheduledAt={gte:new Date('2026-01-01'),lte:new Date('2027-01-01')};
 if([704,705,707,708].includes(id)){await set(`"batchId"='JobBatch2'`);w.batchId=id>=707?{in:['JobBatch2']}:'JobBatch2'}
 if(id===778)await set(`"textContent"='just one'`);
}
