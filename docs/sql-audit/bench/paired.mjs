import {connect,sqlId,tsv} from './db.mjs';
import {measure,dump,rawCases} from './measure.mjs';
import assert from 'node:assert/strict';
// Use identical values for both sides, including empty child sets.
const refs=[['Job','providerId','Provider2'],['ExportTask','projectId','Project2'],['OAuthAuthorizationCode','userId','User2'],['OAuthAccessToken','clientId','OAuthClient2'],['DeliveryTask','productId','Product2'],['Project','groupId','ProjectGroup2']];
const base=await connect('base'),index=await connect('index'),costs=[],plans=[];
try{
 for(const [t,f,v] of refs)for(const mode of ['empty','matching']){
  for(const [c,stage] of [[base,'base'],[index,'index']]){
   const sql='SELECT 1 FROM '+sqlId(t)+' WHERE '+sqlId(f)+'=$1 FOR KEY SHARE';
   const result=await measure(c,stage,{info:{stage,id:t,mode,field:f},sql,values:[mode==='matching'?v:'missing-bench']},plans);
   assert(!result.error);if(stage==='index')assert.equal(result.rows,costs.at(-1).rows);
   costs.push(result)
  }
 }
}finally{await base.end();await index.end();tsv('fk-paired.tsv',costs);dump('fk-paired',plans);console.log('FK',costs.length)}
